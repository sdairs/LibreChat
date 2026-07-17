import { Pool } from 'pg';
import { logger } from '@librechat/data-schemas';
import { INTERRUPT } from '@langchain/langgraph-checkpoint';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import type {
  Checkpoint,
  ChannelVersions,
  PendingWrite,
  CheckpointMetadata,
} from '@langchain/langgraph-checkpoint';
import type { TCheckpointerConfig } from 'librechat-data-provider';
import type { RunnableConfig } from '@langchain/core/runnables';

/**
 * Durable checkpointing for human-in-the-loop (HITL) resume.
 *
 * This is the seam between LibreChat and LangGraph's checkpoint machinery. A run
 * that pauses for tool approval suspends its graph state to a checkpoint; resuming
 * rebuilds that state on a *fresh* `Run` (see `agents/run.ts`), which only works if
 * the checkpoint outlives the original request — across a restart, or on another
 * replica. So HITL needs a durable saver, not the SDK's process-local `MemorySaver`.
 *
 * Two adapters sit behind the one interface ({@link getAgentCheckpointer}):
 *   - {@link LazyPostgresSaver} over the app's Postgres (the default), and
 *   - `undefined`, which lets the SDK install its own in-process `MemorySaver`
 *     (single-process / dev, or whenever `DATABASE_URL` isn't configured).
 *
 * **Storage layout (data-stack P3).** The saver's four library-managed tables
 * (`checkpoints`, `checkpoint_blobs`, `checkpoint_writes`, `checkpoint_migrations`)
 * live in a dedicated Postgres schema — {@link LANGGRAPH_SCHEMA} — so they never
 * collide with the Drizzle-managed application tables in `public`. These tables are
 * owned by `@langchain/langgraph-checkpoint-postgres`, NOT by Drizzle: their DDL is
 * created and migrated by {@link PostgresSaver.setup}, and they carry no RLS policy
 * (checkpoints are keyed by `thread_id` = the globally-unique conversationId, so
 * there is nothing tenant-scoped to isolate).
 *
 * **Roles.** DDL (`CREATE SCHEMA` + the migration `CREATE TABLE`s in `setup()`)
 * needs owner privileges, so it runs once through {@link getMigrateConnectionString}
 * (`MIGRATE_DATABASE_URL`, the migration-capable role). Immediately after, the schema
 * and its tables are granted to the least-privileged application role parsed from
 * {@link getAppConnectionString} (`DATABASE_URL`), and every steady-state
 * `put`/`putWrites`/`getTuple`/`deleteThread` runs on an app-role pool. This mirrors
 * the Drizzle split (owner migrates, app connects) — see `db/config.ts`.
 *
 * **Reclamation.** Unlike the former Mongo saver there is no TTL index backstop: the
 * library tables are outside the P4 sweeper's Drizzle-table set. A paused run's
 * checkpoint is reclaimed eagerly by {@link deleteAgentCheckpoint} /
 * {@link deleteAgentCheckpoints} on every terminal transition (completion, abort,
 * approval expiry — wired in `api/server/index.js`). {@link LazyPostgresSaver} keeps
 * the durable footprint minimal by persisting only checkpoints that a resume can
 * actually target (see its doc-comment), so the common clean-exit turn writes nothing
 * to reclaim in the first place.
 */

/** Postgres schema that houses the library-managed LangGraph checkpoint tables. */
export const LANGGRAPH_SCHEMA = 'langgraph';

/**
 * Soft size threshold that triggers a sweep of STALE write-anchor ids. The map normally
 * holds a handful (each id is consumed by the `put` that immediately follows its
 * `putWrites`); this only bounds a slow leak from a process that dies in that window.
 */
const WRITE_ANCHOR_SWEEP_THRESHOLD = 1024;

/**
 * A write-anchor id is considered stale once this much wall-clock has passed without its
 * matching `put` — a `put` always follows its `putWrites` within the same exit sequence
 * (milliseconds), so anything this old is from a crashed run, never a valid in-flight id.
 * Generous on purpose: we would rather keep a tracked id slightly too long than evict a
 * valid one and mis-classify its (possibly slow-I/O) interrupt `put` as a clean exit.
 */
const WRITE_ANCHOR_STALE_MS = 5 * 60 * 1000;

/**
 * Does a pending-write batch make its checkpoint worth persisting (ANCHOR it)? True if it
 * carries an interrupt (the HITL pause that resume targets) or any real state/delta channel
 * write (a value a later checkpoint's resume depends on). False for pure bookkeeping batches —
 * `__error__` (a failed, non-paused turn), `__no_writes__` (a task that completed without state
 * updates), a lone `__resume__`, `__scheduled__` — which never justify keeping a checkpoint on
 * their own. A false verdict does NOT mean the batch is discarded: bookkeeping rows are still
 * required when the checkpoint is retained (see the buffering in `LazyPostgresSaver.putWrites`);
 * this predicate only decides anchoring.
 *
 * `INTERRUPT` is the one `__`-prefixed channel that IS anchor-worthy; every other `__…__`
 * channel is langgraph bookkeeping. Constants verified against `@langchain/langgraph`.
 */
function hasResumableWrite(writes: PendingWrite[]): boolean {
  return (writes ?? []).some(([channel]) => {
    const name = String(channel);
    return name === INTERRUPT || !name.startsWith('__');
  });
}

/** A bookkeeping-only pending-write batch held until its checkpoint's fate is decided. */
interface BufferedWriteBatch {
  at: number;
  batches: Array<{ config: RunnableConfig; writes: PendingWrite[]; taskId: string }>;
}

/**
 * A `PostgresSaver` that persists ONLY checkpoints carrying a {@link hasResumableWrite resumable}
 * pending write — an interrupt (a HITL pause) or a real-channel/delta anchor — and discards both
 * the no-write checkpoint LangGraph writes on a CLEAN exit and the bookkeeping-only checkpoint of
 * a failed (non-paused) turn.
 *
 * **Why.** With `durability: 'exit'` (set by the SDK whenever a checkpointer is active) the
 * graph persists exactly one checkpoint at the exit boundary on EVERY run — paused or not.
 * A non-paused turn therefore writes a dead checkpoint whose only fate is to be pruned by
 * {@link deleteAgentCheckpoint}. HITL only ever resumes a checkpoint that has pending writes,
 * so the clean (write-less) exit checkpoint is pure write+delete churn on the common path.
 * This saver skips it.
 *
 * **How it tells them apart** (verified empirically with throwaway runnable probes against
 * `@langchain/langgraph@1.4`, not source-reading): under `durability: 'exit'` LangGraph
 * calls `putWrites` for a checkpoint BEFORE the `put` that creates it, with `config.checkpoint_id`
 * equal to that `put`'s `checkpoint.id`. An interrupt records an `INTERRUPT` ("__interrupt__")
 * write; a delta-channel graph records its delta writes on a real (non-`__`-prefixed) channel.
 * A CLEAN exit produces a checkpoint with NO pending writes. So we record the checkpoint id of
 * each `putWrites` that carries a {@link hasResumableWrite resumable} write and persist a `put`
 * only when its `checkpoint.id` was so marked — which keeps interrupt checkpoints AND any
 * real-channel/delta anchors (resume can walk the chain), while dropping the write-less clean
 * exit. Keying on the globally-unique checkpoint id (NOT thread_id) stays correct even when two
 * runs race on the same conversation (`thread_id`). This ordering is a LangGraph-level property
 * of the graph runner, independent of the storage backend, so it holds identically on Postgres.
 *
 * **Bookkeeping batches follow their checkpoint's fate.** Only a {@link hasResumableWrite
 * resumable} batch ANCHORS a checkpoint (justifies persisting it); a bookkeeping-only batch
 * (`__error__`, `__no_writes__`, a lone `__resume__`, …) never does — but whether its ROWS matter
 * depends on whether the checkpoint survives, which `put` decides later. Probe-confirmed both
 * ways: a failed non-paused turn emits `putWrites([__error__])` + `put` — persisting either half
 * would leak (an orphan row or a dead checkpoint) — while a paused Send fan-out records completed
 * siblings as `__no_writes__` markers on the RETAINED interrupt checkpoint, and dropping those
 * re-executes the siblings on resume (duplicated side effects). So bookkeeping batches are
 * BUFFERED in memory until the fate is known: forwarded once the checkpoint is anchored (or was
 * just persisted), dropped when its `put` discards it. Net effect: an errored turn still leaves
 * NOTHING durable (0 checkpoints, 0 write rows), and a retained checkpoint keeps EVERY pending
 * write LangGraph recorded for it — byte-for-byte what a plain `PostgresSaver` would store.
 *
 * For LibreChat's agent graph (standard `Annotation`/`MessagesAnnotation` channels, no
 * `DeltaChannel` — grep-confirmed in `@librechat/agents`) a clean run makes no `putWrites` at all,
 * so this is effectively interrupt-only and the common path writes nothing; the broader
 * real-channel rule just keeps it honest for delta graphs.
 *
 * **Invariant.** Correctness depends on `durability: 'exit'` (which the SDK sets whenever a
 * checkpointer is active): exactly one parentless boundary checkpoint per run, with its
 * `putWrites` ordered before its `put`. Under per-step durability LangGraph instead emits
 * `put`-before-`putWrites` for chained checkpoints — the anchor would arrive too late and a
 * checkpoint could be wrongly discarded. The SDK never runs HITL that way; if that ever changes,
 * this saver must be revisited (a parent-based guard is NOT viable — a resumed turn's clean
 * completion is itself a parented, write-less checkpoint that we correctly discard).
 *
 * **Correctness.** Checkpoints with resumable writes (interrupt + real-channel/delta anchor) and
 * the writes themselves persist exactly as before, so resume is unchanged. The write-less clean
 * checkpoint (and the discarded error-only checkpoint) was only ever written-then-pruned, so
 * not writing it is observationally equivalent; the eager prune remains the backstop.
 * `getTuple`/`list`/`deleteThread`/`setup` are inherited unchanged.
 *
 * Postgres has no per-row size ceiling comparable to MongoDB's 16 MB BSON document limit
 * (large state TOASTs transparently), so the former `CheckpointTooLargeError` preflight is gone.
 */
export class LazyPostgresSaver extends PostgresSaver {
  /** checkpoint id → time the resumable `putWrites` anchoring it arrived; consumed by `put`. */
  private readonly writeAnchorIds = new Map<string, number>();
  /** checkpoint id → time its anchored `put` persisted it, so a bookkeeping batch that lands
   * after the `put` (concurrent dispatch) is forwarded instead of buffered forever. */
  private readonly persistedIds = new Map<string, number>();
  /** checkpoint id → bookkeeping batches parked until the checkpoint persists or is discarded. */
  private readonly bufferedBookkeeping = new Map<string, BufferedWriteBatch>();

  constructor(pool: Pool) {
    super(pool, undefined, { schema: LANGGRAPH_SCHEMA });
  }

  override async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
  ): Promise<void> {
    const checkpointId = config.configurable?.checkpoint_id as string | undefined;
    if (!checkpointId) {
      // No checkpoint id to tie a fate to — forward untouched (the base saver's contract).
      return super.putWrites(config, writes, taskId);
    }
    if (!hasResumableWrite(writes)) {
      // A bookkeeping-only batch (`__error__` from a failed turn, a completed Send-sibling's
      // `__no_writes__` marker, a lone `__resume__`, …). It must NOT anchor the checkpoint,
      // but its rows follow the checkpoint's fate: required on a RETAINED checkpoint
      // (probe-confirmed — dropping a sibling's `__no_writes__` marker re-executes the
      // sibling on resume), an orphan on a discarded one. Forward when the fate is already
      // known to be "persist"; otherwise buffer until an anchoring batch or `put` decides.
      if (this.writeAnchorIds.has(checkpointId) || this.persistedIds.has(checkpointId)) {
        return super.putWrites(config, writes, taskId);
      }
      const buffered = this.bufferedBookkeeping.get(checkpointId);
      if (buffered) {
        buffered.batches.push({ config, writes, taskId });
      } else {
        sweepStale(this.bufferedBookkeeping, (b) => b.at);
        this.bufferedBookkeeping.set(checkpointId, {
          at: Date.now(),
          batches: [{ config, writes, taskId }],
        });
      }
      return;
    }
    // A resumable batch — an interrupt (a HITL pause) or a real state/delta channel a later
    // checkpoint depends on — anchors the checkpoint so its `put` persists it. Keyed on the
    // globally-unique checkpoint id so concurrent runs on the same `thread_id` can't
    // cross-consume anchors. The anchor is recorded BEFORE the awaited super call on purpose:
    // LangGraph dispatches the matching `put` concurrently with `putWrites` (probe-confirmed),
    // so recording after the await could let a slow-I/O interrupt `put` miss its anchor and be
    // wrongly discarded.
    this.recordWriteAnchor(checkpointId);
    try {
      // The checkpoint's fate is now "persist" — flush the bookkeeping batches that
      // arrived before this anchor so the stored pending writes are complete.
      await this.flushBufferedBookkeeping(checkpointId);
      return await super.putWrites(config, writes, taskId);
    } catch (err) {
      // The write batch never landed — best-effort un-anchor so the concurrent `put` doesn't
      // persist a checkpoint whose pending writes are missing (an unresumable phantom pause).
      // If `put` already consumed the anchor, the thrown error still fails the run and the
      // eager prune reclaims the orphan.
      this.writeAnchorIds.delete(checkpointId);
      throw err;
    }
  }

  override async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    if (this.writeAnchorIds.delete(checkpoint.id)) {
      // Carries a resumable write (interrupt / real-channel delta anchor) — persist so resume
      // can read it, and remember the id briefly so any bookkeeping batch dispatched after
      // this `put` is forwarded rather than parked.
      sweepStale(this.persistedIds, (t) => t);
      this.persistedIds.set(checkpoint.id, Date.now());
      const persisted = await super.put(config, checkpoint, metadata, newVersions);
      // A bookkeeping-only `putWrites` dispatched between consuming the anchor and setting
      // `persistedIds` sees neither marker and parks its batch; the concurrent `put` I/O gives
      // it that window. Flush it now that the checkpoint is persisted; without this the marker
      // is dropped and a resume can re-execute already-completed work.
      await this.flushBufferedBookkeeping(checkpoint.id);
      return persisted;
    }
    // No resumable writes ⇒ a clean exit (a non-paused completion, a resumed turn's clean
    // finish, or an error-only turn): discard, and drop the parked bookkeeping batches with
    // it — this is what keeps a failed turn from leaving orphan rows in the writes table.
    // Return the config LangGraph expects (pointing at the checkpoint it believes was saved)
    // so the run finishes normally; nothing durable is written.
    this.bufferedBookkeeping.delete(checkpoint.id);
    return {
      ...config,
      configurable: {
        ...config.configurable,
        checkpoint_id: checkpoint.id,
      },
    };
  }

  /**
   * Track a checkpoint id whose `put` must persist it. Evicts ONLY genuinely-stale ids
   * (older than {@link WRITE_ANCHOR_STALE_MS}, i.e. from a crashed run whose `put` never
   * landed) — never a recent in-flight id — so a slow-I/O interrupt `put` is never
   * mis-classified as a clean exit. If nothing is stale the map is allowed to grow rather
   * than drop a valid id; the next sweep reclaims the crashed ones.
   */
  private recordWriteAnchor(checkpointId: string): void {
    sweepStale(this.writeAnchorIds, (t) => t);
    this.writeAnchorIds.set(checkpointId, Date.now());
  }

  /**
   * Forward the bookkeeping batches parked for `checkpointId` while its fate was undecided,
   * now that the checkpoint is being persisted. Snapshot-and-delete before awaiting so a batch
   * that arrives afterwards can't be double-forwarded — by then the anchor/persisted marker is
   * set, so it forwards directly instead of parking. Shared by the anchoring `putWrites` and by
   * `put` (for a batch parked during the persist I/O window).
   */
  private async flushBufferedBookkeeping(checkpointId: string): Promise<void> {
    const buffered = this.bufferedBookkeeping.get(checkpointId);
    if (!buffered) {
      return;
    }
    this.bufferedBookkeeping.delete(checkpointId);
    await Promise.all(buffered.batches.map((b) => super.putWrites(b.config, b.writes, b.taskId)));
  }
}

/**
 * Evict genuinely-stale entries from a fate-tracking map once it is crowded
 * ({@link WRITE_ANCHOR_SWEEP_THRESHOLD}). Entries from a crashed run (older than
 * {@link WRITE_ANCHOR_STALE_MS}) are reclaimed; recent in-flight entries never are.
 */
function sweepStale<T>(map: Map<string, T>, timeOf: (value: T) => number): void {
  if (map.size < WRITE_ANCHOR_SWEEP_THRESHOLD) {
    return;
  }
  const now = Date.now();
  for (const [id, value] of map) {
    if (now - timeOf(value) > WRITE_ANCHOR_STALE_MS) {
      map.delete(id);
    }
  }
}

/** Default approval window and checkpoint TTL: 24h. */
export const DEFAULT_CHECKPOINT_TTL_SECONDS = 86400;

/** Checkpointer settings with all defaults applied. */
export interface ResolvedCheckpointerConfig {
  /** `'mongo'` is the historical config value for the durable (now Postgres) saver. */
  type: 'mongo' | 'memory';
  /** Approval window / TTL in seconds. */
  ttlSeconds: number;
}

/**
 * Apply defaults to the YAML `endpoints.agents.checkpointer` block. Mirrors
 * {@link resolveRecursionLimit} — the schema stays descriptive, defaults live here. The
 * Mongo-era `checkpoint*CollectionName` fields are no longer read (Postgres tables are
 * library-managed in {@link LANGGRAPH_SCHEMA}); `type: 'mongo'` selects the durable saver.
 */
export function resolveCheckpointerConfig(
  cfg: TCheckpointerConfig | undefined,
): ResolvedCheckpointerConfig {
  return {
    type: cfg?.type ?? 'mongo',
    ttlSeconds:
      typeof cfg?.ttl === 'number' && cfg.ttl > 0 ? cfg.ttl : DEFAULT_CHECKPOINT_TTL_SECONDS,
  };
}

/** Approval-window milliseconds from the resolved config; drives pending-action expiry. */
export function getApprovalTtlMs(cfg: TCheckpointerConfig | undefined): number {
  return resolveCheckpointerConfig(cfg).ttlSeconds * 1000;
}

/** Steady-state (app-role) connection string. Undefined in dev when Postgres isn't configured. */
function getAppConnectionString(): string | undefined {
  return process.env.DATABASE_URL || undefined;
}

/** Migration-capable (owner-role) connection string for one-time `setup()` DDL + grants. */
function getMigrateConnectionString(appConnectionString: string): string {
  return process.env.MIGRATE_DATABASE_URL || appConnectionString;
}

/** The two connection strings the checkpointer builds its pools from. */
interface CheckpointerConnection {
  appConnectionString: string;
  migrateConnectionString: string;
}

/** Test seam: injected connection overrides `DATABASE_URL`/`MIGRATE_DATABASE_URL`. */
let injectedConnection: CheckpointerConnection | undefined;

function resolveConnection(): CheckpointerConnection | undefined {
  if (injectedConnection) {
    return injectedConnection;
  }
  const appConnectionString = getAppConnectionString();
  if (!appConnectionString) {
    return undefined;
  }
  return {
    appConnectionString,
    migrateConnectionString: getMigrateConnectionString(appConnectionString),
  };
}

/** The application role name carried in a Postgres connection string (for GRANTs). */
function roleOf(connectionString: string): string {
  const { username } = new URL(connectionString);
  return decodeURIComponent(username);
}

/**
 * Run the one-time DDL (`CREATE SCHEMA` + the saver's migrations) as the migration-capable
 * role, then grant the schema and its tables to the least-privileged app role so steady-state
 * pools can read/write them. Idempotent: `setup()` is guarded by `checkpoint_migrations`, and
 * `CREATE SCHEMA IF NOT EXISTS` / `GRANT` are safe to re-run.
 */
async function setupLangGraphSchema(connection: CheckpointerConnection): Promise<void> {
  const migratePool = new Pool({ connectionString: connection.migrateConnectionString, max: 1 });
  try {
    await new PostgresSaver(migratePool, undefined, { schema: LANGGRAPH_SCHEMA }).setup();
    await grantAppRole(migratePool, roleOf(connection.appConnectionString));
  } finally {
    await migratePool.end();
  }
}

/**
 * Grant the app role usage of {@link LANGGRAPH_SCHEMA} and DML on its (present and future)
 * tables. A no-op-equivalent grant when the migration and app roles are the same (owner grants
 * to itself). The role is an identifier from the connection string, quoted defensively.
 */
async function grantAppRole(pool: Pool, role: string): Promise<void> {
  const quotedRole = `"${role.replace(/"/g, '""')}"`;
  const schema = `"${LANGGRAPH_SCHEMA}"`;
  await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${quotedRole}`);
  await pool.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${quotedRole}`,
  );
  await pool.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${quotedRole}`,
  );
}

/** The built saver plus the app-role pool backing it (reused for bulk deletes / teardown). */
interface CheckpointerState {
  key: string;
  saver: LazyPostgresSaver;
  appPool: Pool;
}

/**
 * One state per process, built lazily on first use so `setup()` (schema + migrations)
 * runs exactly once. Keyed by the app connection so a connection change rebuilds.
 */
let statePromise: Promise<CheckpointerState | undefined> | undefined;
let cachedKey: string | undefined;
let warnedNoConnection = false;

async function getCheckpointerState(
  cfg: TCheckpointerConfig | undefined,
): Promise<CheckpointerState | undefined> {
  const resolved = resolveCheckpointerConfig(cfg);
  if (resolved.type === 'memory') {
    return undefined;
  }
  const connection = resolveConnection();
  if (!connection) {
    if (!warnedNoConnection) {
      warnedNoConnection = true;
      logger.warn(
        '[checkpointer] DATABASE_URL is not set; HITL runs will use an in-process checkpointer (paused runs will not survive a restart or resolve on another replica).',
      );
    }
    return undefined;
  }
  const key = `${connection.appConnectionString}|${LANGGRAPH_SCHEMA}`;
  if (!statePromise || cachedKey !== key) {
    cachedKey = key;
    statePromise = buildCheckpointerState(connection, key);
  }
  return statePromise;
}

async function buildCheckpointerState(
  connection: CheckpointerConnection,
  key: string,
): Promise<CheckpointerState | undefined> {
  try {
    await setupLangGraphSchema(connection);
    const appPool = new Pool({ connectionString: connection.appConnectionString });
    const saver = new LazyPostgresSaver(appPool);
    logger.info('[checkpointer] Durable Postgres checkpointer ready for HITL resume');
    return { key, saver, appPool };
  } catch (err) {
    // Reset so a later run can retry rather than being stuck on a failed build.
    statePromise = undefined;
    cachedKey = undefined;
    logger.error(
      '[checkpointer] Failed to initialize Postgres checkpointer; falling back to in-process checkpointer:',
      err,
    );
    return undefined;
  }
}

/**
 * The durable saver to hand to `graphConfig.compileOptions.checkpointer`, or
 * `undefined` to let the SDK fall back to its in-process `MemorySaver`.
 *
 * Returns `undefined` when the config selects `memory` or when Postgres isn't configured,
 * so a later run retries once a connection is available. The SDK types the checkpointer as
 * `unknown`, so a {@link LazyPostgresSaver} passes directly.
 */
export async function getAgentCheckpointer(
  cfg: TCheckpointerConfig | undefined,
): Promise<LazyPostgresSaver | undefined> {
  return (await getCheckpointerState(cfg))?.saver;
}

/**
 * Prune a thread's checkpoints on a terminal transition — natural completion,
 * abort, or expiry — so the durable store stays bounded. This is the eager cleanup
 * (there is no TTL index backstop for the library-managed tables). No-op in memory
 * mode or before any run has built the saver (nothing to delete).
 *
 * @param threadId - the LangGraph `thread_id` (LibreChat's conversationId).
 */
export async function deleteAgentCheckpoint(
  threadId: string | undefined,
  cfg?: TCheckpointerConfig,
): Promise<void> {
  if (!threadId) {
    return;
  }
  const saver = await getAgentCheckpointer(cfg);
  if (!saver) {
    return;
  }
  try {
    await saver.deleteThread(threadId);
  } catch (err) {
    logger.warn(`[checkpointer] Failed to delete checkpoints for thread ${threadId}:`, err);
  }
}

/**
 * Bulk variant of {@link deleteAgentCheckpoint} for terminal transitions that cover MANY
 * threads at once — deleting conversations, "delete all", account deletion. One indexed
 * `DELETE … = ANY($1)` per table instead of a `deleteThread` round-trip per thread. Runs on
 * the same app-role pool the saver is built on, against {@link LANGGRAPH_SCHEMA}; like the
 * single-thread variant it no-ops in memory mode or before Postgres is connected, and never
 * throws (the conversations are already gone).
 *
 * @param threadIds - LangGraph `thread_id`s (LibreChat conversationIds); falsy entries skipped.
 */
export async function deleteAgentCheckpoints(
  threadIds: Array<string | null | undefined> | undefined,
  cfg?: TCheckpointerConfig,
): Promise<void> {
  const ids = (threadIds ?? []).filter((id): id is string => Boolean(id));
  if (ids.length === 0) {
    return;
  }
  // Reuse the state gate: memory mode / no connection ⇒ nothing durable to delete.
  const state = await getCheckpointerState(cfg);
  if (!state) {
    return;
  }
  const schema = `"${LANGGRAPH_SCHEMA}"`;
  try {
    // `deleteThread` order (blobs, checkpoints, writes); each is a single indexed statement.
    await state.appPool.query(`DELETE FROM ${schema}.checkpoint_blobs WHERE thread_id = ANY($1)`, [
      ids,
    ]);
    await state.appPool.query(`DELETE FROM ${schema}.checkpoints WHERE thread_id = ANY($1)`, [ids]);
    await state.appPool.query(`DELETE FROM ${schema}.checkpoint_writes WHERE thread_id = ANY($1)`, [
      ids,
    ]);
  } catch (err) {
    logger.warn(
      `[checkpointer] Failed to bulk-delete checkpoints for ${ids.length} thread(s):`,
      err,
    );
  }
}

/** Test-only: inject the checkpointer's connection strings (bypasses env resolution). */
export function __setCheckpointerConnectionForTests(
  connection: CheckpointerConnection | undefined,
): void {
  injectedConnection = connection;
}

/** Test-only: drop the memoized saver (ending its pool) so a fresh build is forced. */
export async function __resetCheckpointerForTests(): Promise<void> {
  const current = statePromise;
  statePromise = undefined;
  cachedKey = undefined;
  warnedNoConnection = false;
  const state = await current?.catch(() => undefined);
  await state?.appPool.end().catch(() => undefined);
}
