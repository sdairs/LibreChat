import { getTableName, sql } from 'drizzle-orm';

import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { Database } from './client';

import {
  aclEntries,
  agentApiKeys,
  conversations,
  expressSessions,
  files,
  keys,
  kv,
  messages,
  personalAccessTokens,
  sessions,
  sharedLinks,
  tokens,
  toolCalls,
  users,
} from './schema';
import { runAsSystem } from '../config/tenantContext';
import logger from '../config/winston';
import { getDb } from './client';

/**
 * The two search-index tables a retention sweep must tombstone in ClickHouse. The kind is
 * forwarded verbatim to {@link OnSearchExpired} so P5 can route to `convos_search` /
 * `messages_search`.
 */
export type SearchExpiredKind = 'conversation' | 'message';

/**
 * Called after a retention sweep deletes conversation/message rows, with the client-facing ids
 * (`conversation_id` / `message_id`) of the just-deleted rows. The seam by which the P4 sweeper
 * emits ClickHouse search tombstones (datastack §6 visibility rule).
 *
 * NO-OP until P5 wires ClickHouse: this fork's search index does not yet exist, so the default
 * ({@link noopOnSearchExpired}) discards the ids. P5 replaces the default at the call site
 * (`deleteExpired`/`startExpiredSweeper` options) with a fire-and-forget CH `is_deleted` write.
 */
export type OnSearchExpired = (kind: SearchExpiredKind, ids: string[]) => void | Promise<void>;

/** Default {@link OnSearchExpired}: discards ids (P5 replaces it with a ClickHouse tombstone write). */
const noopOnSearchExpired: OnSearchExpired = () => undefined;

/** Default rows deleted per statement; the sweep loops until a table is drained. */
const DEFAULT_BATCH_SIZE = 1000;

/** Base cadence for the interval sweeper (single instance, so a plain timer is sufficient). */
const DEFAULT_INTERVAL_MS = 60_000;

/** Upper bound of the random delay added to each cycle to avoid a fixed-phase sweep. */
const DEFAULT_JITTER_MS = 15_000;

/**
 * One expiry rule: a table, the predicate that selects its expired rows, and — for the two
 * retention tables — the client-facing id column to return so {@link OnSearchExpired} can
 * tombstone the ClickHouse search index.
 */
interface SweepRule {
  name: string;
  table: PgTable;
  predicate: SQL;
  hookKind?: SearchExpiredKind;
  returning?: PgColumn;
}

/**
 * Every app-swept expiry, replacing the 11 Mongo TTL indexes (datastack §5 "TTL replacement",
 * p2-schema §1.6) plus the two new PG tables (`express_sessions`, `kv`). The `users` and `files`
 * offsets (`+ interval …`) reproduce the Mongo `expireAfterSeconds` grace exactly. A bare
 * `col < now()` never matches NULL, so the partial `WHERE col IS NOT NULL` indexes are used and
 * non-expiring rows are untouched.
 */
const SWEEP_RULES: SweepRule[] = [
  { name: 'acl_entries', table: aclEntries, predicate: sql`${aclEntries.expiredAt} < now()` },
  {
    name: 'agent_api_keys',
    table: agentApiKeys,
    predicate: sql`${agentApiKeys.expiresAt} < now()`,
  },
  {
    name: 'conversations',
    table: conversations,
    predicate: sql`${conversations.expiredAt} < now()`,
    hookKind: 'conversation',
    returning: conversations.conversationId,
  },
  { name: 'keys', table: keys, predicate: sql`${keys.expiresAt} < now()` },
  {
    name: 'messages',
    table: messages,
    predicate: sql`${messages.expiredAt} < now()`,
    hookKind: 'message',
    returning: messages.messageId,
  },
  {
    name: 'personal_access_tokens',
    table: personalAccessTokens,
    predicate: sql`${personalAccessTokens.expiresAt} < now()`,
  },
  { name: 'sessions', table: sessions, predicate: sql`${sessions.expiration} < now()` },
  { name: 'shared_links', table: sharedLinks, predicate: sql`${sharedLinks.expiredAt} < now()` },
  { name: 'tokens', table: tokens, predicate: sql`${tokens.expiresAt} < now()` },
  { name: 'tool_calls', table: toolCalls, predicate: sql`${toolCalls.expiredAt} < now()` },
  {
    name: 'users',
    table: users,
    predicate: sql`${users.expiresAt} + interval '7 days' < now()`,
  },
  {
    name: 'files',
    table: files,
    predicate: sql`${files.expiresAt} + interval '1 hour' < now()`,
  },
  {
    name: 'express_sessions',
    table: expressSessions,
    predicate: sql`${expressSessions.expire} < now()`,
  },
  { name: 'kv', table: kv, predicate: sql`${kv.expiresAt} < now()` },
];

/**
 * Deletes one batch of expired rows for a rule and returns the count plus (for retention tables)
 * the client-facing ids of the deleted rows. Batches via `ctid IN (… LIMIT n)` so a single
 * statement caps the work regardless of a table's primary-key shape (`kv`/`express_sessions` have
 * no `id` column). `ctid` is stable within the statement, so the delete is race-free.
 */
async function deleteBatch(
  db: Database,
  rule: SweepRule,
  batchSize: number,
): Promise<{ count: number; ids: string[] }> {
  const table = sql.identifier(getTableName(rule.table));
  const returning = rule.returning ? sql` RETURNING ${rule.returning} AS id` : sql``;
  const query = sql`DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ${rule.predicate} LIMIT ${batchSize})${returning}`;
  const result = await db.execute<{ id: string }>(query);
  if (rule.returning) {
    const ids = result.rows.map((row) => row.id);
    return { count: ids.length, ids };
  }
  return { count: result.rowCount ?? 0, ids: [] };
}

/**
 * Drains a single table, looping fixed-size batches until fewer than `batchSize` rows remain, and
 * emits the retention hook once per non-empty batch of hooked rows.
 */
async function sweepRule(
  db: Database,
  rule: SweepRule,
  batchSize: number,
  onSearchExpired: OnSearchExpired,
): Promise<number> {
  let total = 0;
  for (;;) {
    const { count, ids } = await deleteBatch(db, rule, batchSize);
    total += count;
    if (rule.hookKind && ids.length > 0) {
      await onSearchExpired(rule.hookKind, ids);
    }
    if (count < batchSize) {
      break;
    }
  }
  return total;
}

/** Options for a single {@link deleteExpired} sweep. */
export interface DeleteExpiredOptions {
  /** Rows deleted per statement; defaults to {@link DEFAULT_BATCH_SIZE}. */
  batchSize?: number;
  /** Retention-tombstone seam; defaults to a NO-OP until P5 wires ClickHouse. */
  onSearchExpired?: OnSearchExpired;
}

/** Per-table deleted-row counts plus the grand total for one sweep. */
export interface SweepSummary {
  deleted: Record<string, number>;
  total: number;
}

/**
 * Runs one full expiry sweep across every {@link SWEEP_RULES} table. Executes under
 * {@link runAsSystem} so it crosses tenant boundaries (the sweep is a platform maintenance task,
 * not a tenant request) — the RLS policy admits all rows only under the system GUC. Tables are
 * swept sequentially to avoid a burst of concurrent deletes on the single instance.
 */
export async function deleteExpired(options: DeleteExpiredOptions = {}): Promise<SweepSummary> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const onSearchExpired = options.onSearchExpired ?? noopOnSearchExpired;

  return runAsSystem(async () => {
    const db = getDb();
    const deleted: Record<string, number> = {};
    let total = 0;
    for (const rule of SWEEP_RULES) {
      const count = await sweepRule(db, rule, batchSize, onSearchExpired);
      deleted[rule.name] = count;
      total += count;
    }
    if (total > 0) {
      logger.info(`[deleteExpired] swept ${total} expired rows`, deleted);
    }
    return { deleted, total };
  });
}

/** Options for the interval-driven sweeper. */
export interface StartSweeperOptions extends DeleteExpiredOptions {
  /** Base cadence in ms; defaults to {@link DEFAULT_INTERVAL_MS}. */
  intervalMs?: number;
  /** Upper bound of the random delay added per cycle; defaults to {@link DEFAULT_JITTER_MS}. */
  jitterMs?: number;
  /** Run one sweep immediately on start; defaults to `true`. */
  runOnStart?: boolean;
}

/** Handle returned by {@link startExpiredSweeper}; call {@link SweeperHandle.stop} to cancel. */
export interface SweeperHandle {
  stop(): void;
}

/**
 * Starts the app-level TTL sweeper: an optional startup run followed by a self-rescheduling timer
 * (`intervalMs` + random jitter). The single-instance deployment model (datastack §0) makes a
 * plain in-process timer sufficient — no distributed lock. The timer is `unref`'d so it never keeps
 * the process alive, and a cycle is always rescheduled only after the previous one settles, so
 * sweeps never overlap. Failures are logged and the schedule continues.
 */
export function startExpiredSweeper(options: StartSweeperOptions = {}): SweeperHandle {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const jitterMs = options.jitterMs ?? DEFAULT_JITTER_MS;
  const sweepOptions: DeleteExpiredOptions = {
    batchSize: options.batchSize,
    onSearchExpired: options.onSearchExpired,
  };

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const scheduleNext = (): void => {
    if (stopped) {
      return;
    }
    const delay = intervalMs + Math.floor(Math.random() * jitterMs);
    timer = setTimeout(runCycle, delay);
    timer.unref?.();
  };

  async function runCycle(): Promise<void> {
    try {
      await deleteExpired(sweepOptions);
    } catch (error) {
      logger.error('[deleteExpired] sweep cycle failed:', error);
    } finally {
      scheduleNext();
    }
  }

  if (options.runOnStart ?? true) {
    void runCycle();
  } else {
    scheduleNext();
  }

  return {
    stop(): void {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
