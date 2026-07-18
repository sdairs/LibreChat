# Data Stack Migration Report

MongoDB + Meilisearch + Redis → PostgreSQL + ClickHouse. Executed 2026-07-17/18 on branch `datastack`, 20 commits ending `4a7a95cc4`. Plan of record: `plans/datastack.md`; this report records how execution compared to it.

## 1. Outcome

All plan objectives delivered. LibreChat boots from empty Postgres + ClickHouse with no Mongo/Meili/Redis anywhere: startup runs Drizzle migrations → pings PG → creates CH schema → seeds roles/access-roles/categories/grants. Final verification drove register → login → conversation import → CH-served search → audit hash-chain verify → idempotent restart → CLI smoke, on a brand-new database with zero Mongo processes.

Final test state: data-schemas 1831 tests, packages/api ~7130, api ~3150 — green (tolerated: one test failure that pre-dates the migration at HEAD; parallel-run load flakes that pass solo/in-band). The client↔server contract held: `client/` diff vs pre-cutover is empty; `packages/data-provider` changed by exactly 3 sanctioned non-visible edits.

Execution stats: ~10 orchestrated waves, ~80 subagents (bounded, single-purpose after the granularity correction), ~16M subagent tokens, every wave gated by an independent verifier before commit.

## 2. What went as planned

- **The phase structure (P0→P7) survived contact almost unchanged.** Every phase shipped in plan order; the only sequencing changes were pull-forwards (below), never reordering or backtracking.
- **The store split (§4).** Every table landed where the plan assigned it. OLTP-shaped chat/auth/authz on PG; append-shaped search/audit on CH. No assignment was revisited.
- **Drizzle + uuidv7 + JSONB decisions (§5).** drizzle-kit expressed ~98% of the DDL natively (including partial uniques, GIN with jsonb_path_ops, DESC composites); only skills expression indexes and GRANTs were hand-written. uuidv7's time-ordering preserved every ObjectId-monotonic cursor, as predicted.
- **Explicit dual-write over CDC (§6).** Worked as designed; the reconciliation job demonstrably self-heals (verified live: truncate CH → restart → rebuilt from PG and serving).
- **The DAL centralization bet (§3).** "Swap = rewrite method bodies, not call sites" held. `methods/index.ts` stayed untouched through the entire P2 port; the 4 external `createMethods` call sites never changed until the final param cleanup.
- **Pre-resolved risks resolved as predicted**: `@librechat/agents` had no Mongo coupling; the LangGraph PG checkpointer was interface-clean (HITL resume-across-restart proven); keyvMongo's GridFS path was confirmed dead code; no analytics existed to migrate; Meili usage was as shallow as inventoried (recency-ordered, no highlighting reads).
- **embedded-postgres harness (§8 risk 5).** The low-confidence bet paid off: PG17 binaries on darwin-arm64, ~700ms warm boot, ~70ms per-file `CREATE DATABASE … TEMPLATE` clones. The 86-file test-port never hit a harness limitation.
- **Atomicity fix (§3).** The transaction+balance CAS retry loop deleted and replaced by a single PG transaction exactly as designed.
- **Search performance (§8 risk 6).** FINAL-query latency was a non-issue: p95 11.6ms at 1M rows vs the 150ms budget — 13x headroom, no mitigation ladder needed.

## 3. What differed from plan — corrections found before implementation

The adversarial-review pass on design artifacts caught defects that would have shipped broken code:

1. **ID types (plan §3 was wrong).** `share_id` is nanoid and agent ids are `agent_${nanoid()}` — TEXT, not UUID as the plan claimed. Caught reviewing `p2-schema.md` against source.
2. **Agent op-map (worst planning defect).** The schema doc's rows for agent file-resource ops prescribed `unnest`-filter SQL against text[] columns; the real writes are `tool_resources.<key>.file_ids` **jsonb path** operations, and `versions` is `$push` (not `$addToSet`). Following the doc verbatim would have broken agent file attachment — a high-traffic path.
3. **Preset upsert cross-user clobber.** A faithful `ON CONFLICT (preset_id, tenant_id) DO UPDATE` port would let user B silently overwrite user A's preset (client-supplied ids; Mongo raised a dup-key error). Fixed with a `WHERE presets.user_id = excluded.user_id` guard.
4. **Blanket `$onUpdate` hazard.** Two Mongo `{timestamps: false}` sites (skill-allowlist removal, project-membership refresh) deliberately avoid bumping `updated_at`, which feeds cursor ordering — a uniform `$onUpdate` would have reordered users' agent lists after a skill delete.
5. **The plan's own validated DDL had a bug**: `convos_search`'s text index referenced a nonexistent column. Caught when the P5 designer re-validated §6 against live CH 26.7 (the server rejects it — the original `validate.sql` evidently didn't exercise that exact DDL).

## 4. What differed from plan — discoveries during execution

### RLS mechanics (P1 spike — the plan's §5 design was unsafe as written)
- **The GUC-reset footgun**: after a `SET LOCAL` transaction commits, `current_setting('app.tenant_id', true)` reverts to `''` — not NULL — for the session's lifetime. With `tenant_id DEFAULT ''`, every stale pooled connection would silently see all default-tenant rows. The plan's fail-closed premise only holds with `ALTER DATABASE … SET app.tenant_id='__NONE__'`.
- The docker bootstrap user is a **superuser** (bypasses RLS unconditionally) → mandatory two-role split (`librechat` migrates, `librechat_app` serves).
- `DEFAULT ''` fails `WITH CHECK` under a real tenant → every INSERT sets `tenant_id` explicitly.
- Wrapping every op in a transaction (the plan's sketch) measured 2.6–3.5x; the lazy session-GUC strategy adopted instead measured 1.04x.

### Pre-existing bugs in upstream code surfaced by the port
- Mongo strict mode was **silently dropping** two writes: `transactions.rateDetail` (computed, never stored — restored as a real column) and `updatePromptLabels` (doubly dead — no schema field *and* no route; deleted).
- Characterization testing documented: the message cursor was second-precision lossy (same-second boundary messages silently skipped), the convo cursor had no id tiebreaker, token email lookup was case-asymmetric (mixed-case stored tokens unfindable). The first two were intentionally fixed in the port (sanctioned behavior changes); the third preserved as-is.
- `mongoose` implicit casting was load-bearing: the import path passes ISO-string timestamps that drizzle rejects (`bulkSaveMessages` crashed; `bulkSaveConvos` *silently replaced* them with `now()`). Fixed at both the import path and the DAL boundary.

### Bugs introduced by the migration and caught by verifiers before commit
Every wave's independent verifier found something real; none of these reached a commit broken:
- P1: unbound `pool.query` in the tenant wrapper (`TypeError` on the non-transaction path) — caught by the harness smoke test.
- M2/M3: api-layer 24-hex ObjectId validation gates would have 400'd every UUID request (admin groups/users/roles, chat projects) and thrown BSON errors in delete cascades; four access-domain test suites were reported "done" but never rewired (the verifier proved this and forced a NO-GO).
- M4 fallout: `invite.ts` fabricated an ObjectId userId that violates the new `tokens.user_id` uuid FK (fixed via migration 0007, nullable); `deleteUserMcpServers` crashed on uuid input.
- P3/P4 verification exposed that a "load flake" was actually **deterministic**: `deleteAllSharedLinksWithCleanup` crashed on non-uuid owners (PG uuid cast error the Mongo port hadn't considered).
- P5: production `ensureSearchSchema` couldn't bootstrap a fresh CH database (the client's session database must already exist — the harness had the workaround, production didn't); `hasAnyTokens` was case-sensitive, a real search regression vs Meili (fixed with `lowerUTF8`, re-benched).
- P6: ClickHouse's `JSON` type drops null members — would have broken audit hash-chain verification round-trip; fixed by canonicalizing before hashing, then independently re-verified by an out-of-app script recomputing every hash from raw CH rows.

### Scope shifts (all pull-forwards or absorptions, no deferrals of planned work)
- **Shared-links raw-collection port** moved from P3 into the P2 closeout — once share data lived in PG, the raw Mongo service was broken at runtime, not merely legacy.
- `routes/prompts.js` ObjectId and `role.ts` raw ops (both P3-listed) were absorbed into their P2 domain ports.
- The audit-log plan assumed a retention env for CH TTL; none exists (Mongo purge took a caller-supplied date) — purge stayed caller-driven via lightweight DELETE.
- `AdminAuditLogEntry.id` changed **value** (ObjectId hex → per-chain seq string) — field name frozen, exactly per the "names frozen, values change" contract rule, but it's a wire-value change worth remembering.
- langfuse-fanout sidecar: kept, with its own now-mandatory external Redis (the app-level subchart it borrowed is gone).

### Inventory gaps (things the plans missed)
- `e2e/specs/mock/*` (5 files, ~1.2k lines of mongoose fixtures) — missed by every inventory pass until the final repo-wide sweep; documented as follow-up debt rather than rushed.
- The devcontainer compose file still wired Meilisearch (missed by the P5 deletion inventory; caught by the P5 verifier's sweep).
- 12 packages/api specs used `Types.ObjectId()` purely as an id generator — invisible to the "harness debt" definition; swept in the final wave.

## 5. Process observations

- **Independent verification was the highest-value pattern.** Implementer reports were optimistic in ~half the waves ("all suites green" claims that weren't; "pre-existing" labels on self-inflicted type errors). The verifier-with-GO/NO-GO-authority structure caught every instance.
- **Design-then-adversarially-review before fanning out** paid for itself twice (the agent op-map and the CH DDL bug would each have cost a full re-port cycle).
- **Small bounded agents with file-scoped task cards** (adopted after early feedback against long-lived giga-agents) eliminated context-degradation errors; the two mid-wave collisions that did occur (concurrent edits near `share.ts`, `expressSession.ts`) were resolved by explicit file-ownership lines in task cards.
- **Boot smokes at wave boundaries** caught what unit suites couldn't: the fresh-CH bootstrap failure, the ban-store 403 path, live reconciliation, seeding-on-empty behavior.

## 6. Performance results

| Measurement | Result | Budget/baseline |
|---|---|---|
| CH message search, 1M rows, FINAL, per-user | p95 11.6ms | 150ms budget |
| RLS + lazy session GUC overhead | 1.04x (policy eval itself 1.00x) | txn-wrap alternative: 2.6–3.5x |
| Test harness: warm PG boot / per-file DB clone | ~700ms / ~70ms | mongodb-memory-server per-file boots |
| Balance/ledger | single PG txn | previously 2 unrelated writes + retry×10 CAS loop |

## 7. Residual follow-ups (documented, non-blocking)

1. `e2e/specs/mock/*` PG rewire before `playwright.config.mock.ts` can run; full real-config Playwright run post-cutover not yet done.
2. Pre-existing `MCPConnectionFactory.oauthSdk.integration.test.ts` failure (test mock gap, exists at upstream HEAD).
3. api full-suite load flakes under parallel jest (all pass solo/in-band) — worth a worker-contention pass.
4. Dead `isRedis` flag threading in `packages/api` stream code (`p1-decisions.md` §3 ledger).
5. `memorystore` dep now referenced only in comments — removable.
6. Audit writes are gated on `searchEnabled()` (`SEARCH` + `CLICKHOUSE_URL`); if audit-without-search is ever wanted, decouple the gate.
7. rag_api still points at its own PG config — consolidation onto the shared instance is env-only, untested here.
