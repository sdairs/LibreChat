# P5.7 — ClickHouse Search Scale Validation (risk #6 closure)

Status: **PASS** — thresholds met on the first (production, `FINAL`) query shape; the mitigation ladder was **not** triggered, so no production settings/schema change was made. Run 2026-07-17.

Parents: `plans/p5-design.md` §7.3 (acceptance thresholds + mitigation ladder), §5 (search query shape), §4 (reconciliation aggregate); `plans/datastack.md` §6, risk #6.

## Script

`packages/data-schemas/scripts/searchbench.ts` (tsx, standalone against `@clickhouse/client`).
Run: `node_modules/.bin/tsx packages/data-schemas/scripts/searchbench.ts`

It creates a throwaway database (`p5_searchbench`) on the local server, loads the synthetic corpus, benchmarks the exact production query strings (copied verbatim from `src/clickhouse/{ddl,queries,reconcile}.ts` — same DDL, same `FINAL` id-lookup, same reconciliation aggregate), prints p50/p95/p99, and **drops the database on exit** (`BENCH_KEEP=1` to retain; `BENCH_DB`/`BENCH_USERS`/`BENCH_MSGS_PER_USER`/`BENCH_ITERS` override the defaults). It is intentionally PG-free: only the ClickHouse read/reconcile shapes are under test here.

## Corpus (per §7.3)

- **1,050,318 `messages_search` rows** = 200 users × 5,000 live messages + 50,318 tombstone versions (5% rate). Under `FINAL` this dedups to 1,000,000 − (tombstoned messages) visible rows.
- **50,000 `convos_search` rows** = 200 users × 250 conversations (≈20 messages/convo).
- `tenant_id = ''` (single-instance production default; the effective ORDER BY prefix is therefore `user_id`).
- ~40-word synthetic message bodies / 6-word titles over a filler vocabulary, with three marker terms of known per-user selectivity — verified against a kept corpus:

  | class | term | per-user match rate | matches / 5,000 |
  |---|---|---|---|
  | common | `zephyrterm` | ~48% | 2,403 |
  | medium | `quasarterm` | ~5% | 266 |
  | rare | `obeliskterm` | ~0.1% | 6 |

  Dedup/tombstone correctness also verified on that corpus: raw 50,000 → `FINAL` 48,628, and `countIf(is_deleted = 1)` over `FINAL` = 0 (tombstones hidden).
- Inserts: 10,000-row batches, `async_insert = 1, wait_for_async_insert = 1` (`insert-batch-size`). Full load in **10.4 s**.

## Acceptance thresholds (§7.3)

- search **p95 ≤ 150 ms** and **p50 ≤ 50 ms** (warm)
- reconciliation aggregate **≤ 5 s**

## Results (warm, 100 iterations per search shape, dev hardware)

Hardware: Apple M4 Pro, 14 cores, 24 GB; macOS 26.5.2; local ClickHouse 26.7.1.575 (native, HTTP :8123).

| Query (production shape) | p50 | p95 | p99 | verdict |
|---|---|---|---|---|
| **message search — `messages_search FINAL`, `hasAnyTokens(text, …)`** (§5) | **6.3 ms** | **7.9 ms** | 8.2 ms | PASS |
| &nbsp;&nbsp;· common term | 6.4 ms | 8.2 ms | 8.3 ms | |
| &nbsp;&nbsp;· medium term | 6.7 ms | 7.8 ms | 8.1 ms | |
| &nbsp;&nbsp;· rare term | 5.9 ms | 7.9 ms | 8.2 ms | |
| **convo search — `convos_search FINAL`, `hasAnyTokens(title, …)`** (§5) | **4.3 ms** | **4.6 ms** | 4.9 ms | PASS |
| **reconcile aggregate — `messages_search FINAL` GROUP BY (tenant, user)** (§4) | 14.0 ms | 14.4 ms | 14.4 ms | PASS |
| **reconcile aggregate — `convos_search FINAL` GROUP BY (tenant, user)** (§4) | 4.3 ms | 4.5 ms | 4.5 ms | PASS |

All search p95 values are **~20× under** the 150 ms budget and p50 **~8× under** the 50 ms budget; reconciliation aggregates are **~350× under** the 5 s budget. Latency is flat across term selectivity (rare↔common), confirming the design thesis: `FINAL` cost is bounded by the `(tenant_id, user_id)` ORDER BY prefix (one user's ≈5,000-row slice), and the `text` skip-index prunes granules regardless of match count.

## Mitigation ladder (§7.3) — NOT triggered

Thresholds were met on the primary production shape, so **no mitigation was applied and no production code/settings changed.** The first ladder rung (drop `FINAL` from the id-lookup, dedupe app-side by `argMax(is_deleted, updated_at)` `HAVING del = 0`) was measured anyway for reference:

| Query | p50 | p95 | p99 |
|---|---|---|---|
| message search — no-`FINAL` GROUP BY dedup | 4.2 ms | 4.6 ms | 4.8 ms |

The no-`FINAL` variant is marginally faster (≈3 ms), but the gap is far inside the budget and does not justify moving off the simpler, self-evidently-correct `FINAL` read. **Recommendation: keep `FINAL` (`queries.ts` unchanged).** Should a future workload (much larger per-user slices, or many parts before merge) push the `FINAL` id-lookup toward the budget, the no-`FINAL` `argMax`/`HAVING` rewrite is the documented, validated drop-in for `searchIndex()` in `src/clickhouse/queries.ts`; schema changes remain the last resort.

## Addendum — case-insensitive query shape (P5 verification fix, 2026-07-17)

Boot-smoke verification found `hasAnyTokens(text, {q})` is **case-sensitive** (searching
`zanzibarflux` missed title `Zanzibarflux …`), a regression vs Meilisearch. `searchIndex()` in
`src/clickhouse/queries.ts` now folds both sides: `hasAnyTokens(lowerUTF8(<col>), lowerUTF8({q:String}))`.
The expression defeats the text skip-index, but the primary key still prunes to the
`(tenant_id, user_id)` slice. Bench re-run with the shipped shape (same corpus/hardware/thresholds):

| Query (shipped shape) | p50 | p95 | p99 | verdict |
|---|---|---|---|---|
| message search — `FINAL`, `hasAnyTokens(lowerUTF8(text), lowerUTF8({q}))` | 10.0 ms | 11.6 ms | 12.2 ms | PASS |
| convo search — `FINAL`, `hasAnyTokens(lowerUTF8(title), lowerUTF8({q}))` | 4.4 ms | 4.7 ms | 4.8 ms | PASS |
| reconcile aggregate — messages | 15.7 ms | 16.2 ms | 16.6 ms | PASS |
| reconcile aggregate — convos | 4.6 ms | 4.9 ms | 4.9 ms | PASS |

Still ~13× under the p95 budget. If a future workload needs the skip-index back, add a
`text_lower String MATERIALIZED lowerUTF8(text)` column + text index (additive `ALTER … IF NOT EXISTS`
in `ddl.ts`) and point the query at it.

## Reproduction

```
node_modules/.bin/tsx packages/data-schemas/scripts/searchbench.ts
```

Cleanup after this run confirmed: `SHOW DATABASES` returns only `INFORMATION_SCHEMA`, `default`, `information_schema`, `system` (bench databases `p5_searchbench`, `p5_smoke`, `p5_verify` all dropped).
