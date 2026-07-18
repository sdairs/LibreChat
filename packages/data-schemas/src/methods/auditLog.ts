import { createHash } from 'node:crypto';
import type { ClickHouseClient } from '@clickhouse/client';
import type {
  AdminAuditLogEntry,
  AuditAction,
  AuditActor,
  AuditActorType,
  AuditCategory,
  AuditChainVerification,
  AuditContext,
  AuditLog,
  AuditLogFilters,
  AuditLogPage,
  AuditMetadata,
  AuditOutcome,
  AuditSeverity,
  AuditTarget,
  PurgeAuditLogOptions,
  PurgeAuditLogResult,
  RecordAuditEntryInput,
  RecordAuditEntryOptions,
  VerifyAuditChainOptions,
} from '~/types';
import { AUDIT_ACTION_CATEGORY } from '~/types/admin';
import { getClickHouse } from '~/clickhouse';
import logger from '~/config/winston';

/** Sentinel `chainKey` for platform-level (non-tenant) audit entries. */
export const PLATFORM_CHAIN_KEY = '__platform__';

/** Genesis link: the `prevHash` of the first entry in any chain. */
export const GENESIS_HASH: string = '0'.repeat(64);

const AUDIT_TABLE = 'audit_log';
const DEFAULT_LIMIT = 100;
export const MAX_AUDIT_LOG_LIMIT = 500;
/**
 * Upper bound on rows emitted by the CSV export stream. At 100k rows per tenant
 * per export request, a careless admin script (or a hostile auditor) can keep a
 * cursor and a Node worker busy without saturating either; beyond that, exports
 * should be sliced by `from`/`to`.
 */
export const MAX_AUDIT_EXPORT_ROWS = 100_000;
/**
 * Upper bound on rows verified in a single HTTP-triggered integrity check. Full
 * offline jobs can pass a larger value explicitly when needed.
 */
export const MAX_AUDIT_VERIFY_ROWS = 100_000;
/** Record-format version stamped on every new entry. */
export const AUDIT_SCHEMA_VERSION = 1;
const MAX_SEARCH_LENGTH = 200;

export interface AuditLogMethods {
  recordAuditEntry: (
    input: RecordAuditEntryInput,
    options?: RecordAuditEntryOptions,
  ) => Promise<AuditLog | null>;
  listAuditLogPage: (
    tenantId: string | undefined,
    filters: AuditLogFilters,
  ) => Promise<AuditLogPage>;
  findAuditLogEntry: (
    tenantId: string | undefined,
    id: string,
  ) => Promise<AdminAuditLogEntry | null>;
  streamAuditLogEntries: (
    tenantId: string | undefined,
    filters: Omit<AuditLogFilters, 'offset' | 'limit' | 'cursor'>,
    onEntry: (entry: AdminAuditLogEntry) => void | Promise<void>,
    options?: { isCancelled?: () => boolean; maxRows?: number },
  ) => Promise<{ count: number; truncated: boolean }>;
  verifyAuditChain: (
    tenantId: string | undefined,
    options?: VerifyAuditChainOptions,
  ) => Promise<AuditChainVerification>;
  purgeAuditLogEntries: (
    tenantId: string | undefined,
    options: PurgeAuditLogOptions,
  ) => Promise<PurgeAuditLogResult>;
}

/** The raw ClickHouse `audit_log` row as returned by `SELECT_COLUMNS`. `seq` is a
 * `UInt64` (rendered as a string over JSON), `created_ms` is the row's
 * `created_at` projected to epoch milliseconds, and `metadata` is the `JSON`
 * column (an empty object when no metadata was stored). Absent optional strings
 * come back as `''`. */
interface AuditRow {
  chain_key: string;
  seq_str: string;
  created_ms: string | number;
  category: AuditCategory;
  action: AuditAction;
  outcome: AuditOutcome;
  severity: AuditSeverity;
  actor_type: AuditActorType;
  actor_id: string;
  actor_name: string;
  target_type: string;
  target_id: string;
  target_name: string;
  request_id: string;
  ip: string;
  user_agent: string;
  session_id: string;
  metadata: AuditMetadata;
  prev_hash: string;
  hash: string;
  schema_version: number;
  tenant_id: string;
}

/** The row shape written on insert (native JS types; `created_at` as ISO-8601,
 * parsed by the client's `best_effort` datetime input). */
interface AuditInsertRow {
  chain_key: string;
  seq: number;
  created_at: string;
  category: AuditCategory;
  action: AuditAction;
  outcome: AuditOutcome;
  severity: AuditSeverity;
  actor_type: AuditActorType;
  actor_id: string;
  actor_name: string;
  target_type: string;
  target_id: string;
  target_name: string;
  request_id: string;
  ip: string;
  user_agent: string;
  session_id: string;
  metadata: AuditMetadata;
  prev_hash: string;
  hash: string;
  schema_version: number;
  tenant_id: string;
}

/**
 * Columns for every read path. `seq` is stringified (aliased `seq_str` so it
 * never shadows the base `UInt64` column referenced by WHERE/ORDER BY) to keep
 * its value precise over JSON; `created_at` is projected to epoch milliseconds
 * so a `Date` (and thus the exact `toISOString()` used by the hash) reconstructs
 * without any server-timezone string parsing.
 */
const SELECT_COLUMNS = `chain_key, toString(seq) AS seq_str, toUnixTimestamp64Milli(created_at) AS created_ms,
category, action, outcome, severity,
actor_type, actor_id, actor_name, target_type, target_id, target_name,
request_id, ip, user_agent, session_id,
metadata, prev_hash, hash, schema_version, tenant_id`;

function idToString(id: string | { toString(): string }): string {
  return typeof id === 'string' ? id : id.toString();
}

/** Distinguishes tenant chains from the platform chain so a tenant whose id is
 * literally the platform sentinel cannot share the platform's audit chain. */
const TENANT_CHAIN_PREFIX = 'tenant:';

/** Tenant scope → chain key. Blank/whitespace tenant is the platform chain;
 * tenant ids are namespaced so they can never collide with `PLATFORM_CHAIN_KEY`. */
export function auditChainKey(tenantId?: string): string {
  return typeof tenantId === 'string' && tenantId.trim().length > 0
    ? `${TENANT_CHAIN_PREFIX}${tenantId}`
    : PLATFORM_CHAIN_KEY;
}

function normalizeTenantId(tenantId?: string): string | undefined {
  return typeof tenantId === 'string' && tenantId.trim().length > 0 ? tenantId : undefined;
}

/** Non-empty string, else undefined — the `''` sentinel a plain (non-Nullable)
 * ClickHouse `String` column uses for an absent value. */
function present(value?: string): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Drop `null`/`undefined` values; collapse an empty map to `undefined` so the
 * field is omitted entirely (and hashes identically on read-back). `null` is
 * dropped — not kept — because the ClickHouse `JSON` type discards null members,
 * so keeping them would desynchronize the write-time and verify-time hashes.
 */
function normalizeMetadata(metadata?: AuditMetadata): AuditMetadata | undefined {
  if (!metadata) return undefined;
  const out: AuditMetadata = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (value != null) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeContext(context?: AuditContext): AuditContext | undefined {
  if (!context) return undefined;
  const out: AuditContext = {};
  if (context.requestId) out.requestId = context.requestId;
  if (context.ip) out.ip = context.ip;
  if (context.userAgent) out.userAgent = context.userAgent;
  if (context.sessionId) out.sessionId = context.sessionId;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Deterministic JSON: object keys sorted recursively so two semantically equal
 * entries always serialize to the same string. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(',')}}`;
}

/** The subset of an entry covered by the per-entry hash (everything but `hash`).
 * Building it identically on the write path and from a read-back row is what
 * keeps write-time and verify-time recomputation in exact agreement. */
type Hashable = Omit<AuditLog, 'hash'>;

function computeEntryHash(entry: Hashable): string {
  const canonical = {
    v: entry.schemaVersion,
    category: entry.category,
    action: entry.action,
    outcome: entry.outcome,
    severity: entry.severity,
    actor: {
      type: entry.actor.type,
      id: entry.actor.id ?? null,
      name: entry.actor.name,
    },
    target: {
      type: entry.target.type,
      id: entry.target.id ?? null,
      name: entry.target.name ?? null,
    },
    metadata: entry.metadata ?? null,
    context: entry.context
      ? {
          requestId: entry.context.requestId ?? null,
          ip: entry.context.ip ?? null,
          userAgent: entry.context.userAgent ?? null,
          sessionId: entry.context.sessionId ?? null,
        }
      : null,
    tenantId: entry.tenantId ?? null,
    chainKey: entry.chainKey,
    seq: entry.seq,
    prevHash: entry.prevHash,
    createdAt: entry.createdAt.toISOString(),
  };
  return createHash('sha256').update(stableStringify(canonical)).digest('hex');
}

/** Reconstructs the plain audit entry from a read-back ClickHouse row, mapping
 * the `''`/empty-`JSON` sentinels back to absent fields so its hash recomputes
 * identically to write time. */
function toEntry(row: AuditRow): AuditLog {
  const actor: AuditActor = { type: row.actor_type, name: row.actor_name };
  const actorId = present(row.actor_id);
  if (actorId !== undefined) actor.id = actorId;
  const target: AuditTarget = { type: row.target_type };
  const targetId = present(row.target_id);
  if (targetId !== undefined) target.id = targetId;
  const targetName = present(row.target_name);
  if (targetName !== undefined) target.name = targetName;

  const metadata = normalizeMetadata(row.metadata);
  const context = normalizeContext({
    requestId: row.request_id,
    ip: row.ip,
    userAgent: row.user_agent,
    sessionId: row.session_id,
  });
  const tenantId = present(row.tenant_id);

  const entry: AuditLog = {
    schemaVersion: row.schema_version,
    category: row.category,
    action: row.action,
    outcome: row.outcome,
    severity: row.severity,
    actor,
    target,
    chainKey: row.chain_key,
    seq: Number(row.seq_str),
    prevHash: row.prev_hash,
    hash: row.hash,
    createdAt: new Date(Number(row.created_ms)),
  };
  if (metadata !== undefined) entry.metadata = metadata;
  if (context !== undefined) entry.context = context;
  if (tenantId !== undefined) entry.tenantId = tenantId;
  return entry;
}

/** Serializes a plain entry into the ClickHouse insert row (absent fields → the
 * `''`/empty-`JSON` sentinels `toEntry` reverses). */
function toRow(entry: AuditLog): AuditInsertRow {
  return {
    chain_key: entry.chainKey,
    seq: entry.seq,
    created_at: entry.createdAt.toISOString(),
    category: entry.category,
    action: entry.action,
    outcome: entry.outcome,
    severity: entry.severity,
    actor_type: entry.actor.type,
    actor_id: entry.actor.id ?? '',
    actor_name: entry.actor.name,
    target_type: entry.target.type,
    target_id: entry.target.id ?? '',
    target_name: entry.target.name ?? '',
    request_id: entry.context?.requestId ?? '',
    ip: entry.context?.ip ?? '',
    user_agent: entry.context?.userAgent ?? '',
    session_id: entry.context?.sessionId ?? '',
    metadata: entry.metadata ?? {},
    prev_hash: entry.prevHash,
    hash: entry.hash,
    schema_version: entry.schemaVersion,
    tenant_id: entry.tenantId ?? '',
  };
}

function toWire(row: AuditRow): AdminAuditLogEntry {
  const entry = toEntry(row);
  const wire: AdminAuditLogEntry = {
    id: String(entry.seq),
    schemaVersion: entry.schemaVersion,
    category: entry.category,
    action: entry.action,
    outcome: entry.outcome,
    severity: entry.severity,
    actor: {
      type: entry.actor.type,
      name: entry.actor.name,
      ...(entry.actor.id != null ? { id: entry.actor.id } : {}),
    },
    target: {
      type: entry.target.type,
      ...(entry.target.id != null ? { id: entry.target.id } : {}),
      ...(entry.target.name != null ? { name: entry.target.name } : {}),
    },
    integrity: { seq: entry.seq, hash: entry.hash, prevHash: entry.prevHash },
    timestamp: entry.createdAt.toISOString(),
  };
  if (entry.metadata != null) wire.metadata = entry.metadata;
  if (entry.context != null) wire.context = entry.context;
  if (entry.tenantId != null) wire.tenantId = entry.tenantId;
  return wire;
}

function clampLimit(limit?: number): number {
  if (!limit || Number.isNaN(limit) || limit < 1) return DEFAULT_LIMIT;
  return Math.min(Math.floor(limit), MAX_AUDIT_LOG_LIMIT);
}

/** ClickHouse query-parameter values used across the audit read paths. */
type QueryParam = string | number | string[];

/**
 * Builds the shared `WHERE` clause (chain scope + facet/substring/date filters)
 * and its query parameters. Chain scoping is always applied first; substring
 * matches use `positionCaseInsensitiveUTF8` (case-insensitive, injection-safe via
 * bound params — the Mongo `$regex/'i'` equivalent). The `(chain_key, seq)`
 * primary key bounds every scan to a single chain.
 */
function buildFilter(
  chainKey: string,
  filters: AuditLogFilters,
): { clause: string; params: Record<string, QueryParam> } {
  const conditions: string[] = ['chain_key = {chainKey:String}'];
  const params: Record<string, QueryParam> = { chainKey };

  if (filters.category && filters.category.length > 0) {
    conditions.push('category IN ({category:Array(String)})');
    params.category = filters.category;
  }
  if (filters.action && filters.action.length > 0) {
    conditions.push('action IN ({action:Array(String)})');
    params.action = filters.action;
  }
  if (filters.outcome && filters.outcome.length > 0) {
    conditions.push('outcome IN ({outcome:Array(String)})');
    params.outcome = filters.outcome;
  }
  if (filters.severity && filters.severity.length > 0) {
    conditions.push('severity IN ({severity:Array(String)})');
    params.severity = filters.severity;
  }
  if (filters.actorType) {
    conditions.push('actor_type = {actorType:String}');
    params.actorType = filters.actorType;
  }
  if (filters.actorQuery) {
    conditions.push('positionCaseInsensitiveUTF8(actor_name, {actorQuery:String}) > 0');
    params.actorQuery = filters.actorQuery;
  }
  if (filters.targetType) {
    conditions.push('target_type = {targetType:String}');
    params.targetType = filters.targetType;
  }
  if (filters.targetQuery) {
    conditions.push('positionCaseInsensitiveUTF8(target_name, {targetQuery:String}) > 0');
    params.targetQuery = filters.targetQuery;
  }
  if (filters.capability) {
    conditions.push(
      'positionCaseInsensitiveUTF8(toString(metadata.capability), {capability:String}) > 0',
    );
    params.capability = filters.capability;
  }
  if (filters.from) {
    conditions.push('created_at >= fromUnixTimestamp64Milli({fromMs:Int64})');
    params.fromMs = filters.from.getTime();
  }
  if (filters.to) {
    conditions.push('created_at <= fromUnixTimestamp64Milli({toMs:Int64})');
    params.toMs = filters.to.getTime();
  }
  if (filters.search && filters.search.length > 0) {
    params.search = filters.search.slice(0, MAX_SEARCH_LENGTH);
    conditions.push(
      `(positionCaseInsensitiveUTF8(actor_name, {search:String}) > 0
        OR positionCaseInsensitiveUTF8(target_name, {search:String}) > 0
        OR positionCaseInsensitiveUTF8(action, {search:String}) > 0
        OR positionCaseInsensitiveUTF8(toString(metadata.capability), {search:String}) > 0)`,
    );
  }

  return { clause: conditions.join(' AND '), params };
}

export function createAuditLogMethods(): AuditLogMethods {
  /**
   * Yields rows one at a time from a streamed query so callers can walk large
   * chains (verify, CSV export) without buffering the whole result. Destroying
   * the result set in `finally` releases the socket on early return.
   */
  async function* streamQuery(
    client: ClickHouseClient,
    query: string,
    params: Record<string, QueryParam>,
  ): AsyncGenerator<AuditRow> {
    const resultSet = await client.query({ query, query_params: params, format: 'JSONEachRow' });
    const stream = resultSet.stream<AuditRow>();
    try {
      for await (const batch of stream) {
        for (const row of batch) {
          yield row.json();
        }
      }
    } finally {
      resultSet.close();
    }
  }

  async function fetchRows<T>(
    client: ClickHouseClient,
    query: string,
    params: Record<string, QueryParam>,
  ): Promise<T[]> {
    const resultSet = await client.query({ query, query_params: params, format: 'JSONEachRow' });
    return resultSet.json<T>();
  }

  /** Tail of the chain: the highest `seq` and its hash, or `null` for an empty
   * chain. Single-writer deployment (§0) means this read-then-insert is not
   * raced, so no unique-index serialization is needed. */
  async function chainTail(
    client: ClickHouseClient,
    chainKey: string,
  ): Promise<{ seq: number; hash: string } | null> {
    const rows = await fetchRows<{ seq_str: string; hash: string }>(
      client,
      `SELECT toString(seq) AS seq_str, hash FROM ${AUDIT_TABLE}
WHERE chain_key = {chainKey:String} ORDER BY seq DESC LIMIT 1`,
      { chainKey },
    );
    if (rows.length === 0) return null;
    return { seq: Number(rows[0].seq_str), hash: rows[0].hash };
  }

  async function recordAuditEntry(
    input: RecordAuditEntryInput,
    options?: RecordAuditEntryOptions,
  ): Promise<AuditLog | null> {
    const client = getClickHouse();
    const tenantId = normalizeTenantId(input.tenantId);
    const chainKey = auditChainKey(input.tenantId);
    const category = input.category ?? AUDIT_ACTION_CATEGORY[input.action];
    const outcome = input.outcome ?? 'success';
    const severity =
      input.severity ?? (outcome === 'failure' || outcome === 'denied' ? 'warning' : 'info');
    const actorId = input.actor.id != null ? present(idToString(input.actor.id)) : undefined;
    const actor: AuditActor = {
      type: input.actor.type,
      name: input.actor.name,
      ...(actorId !== undefined ? { id: actorId } : {}),
    };
    const targetId = input.target.id != null ? present(idToString(input.target.id)) : undefined;
    const targetName = present(input.target.name);
    const target: AuditTarget = {
      type: input.target.type,
      ...(targetId !== undefined ? { id: targetId } : {}),
      ...(targetName !== undefined ? { name: targetName } : {}),
    };
    const metadata = normalizeMetadata(input.metadata);
    const context = normalizeContext(input.context);

    try {
      if (!client) {
        throw new Error('ClickHouse is not configured; cannot record audit entry');
      }
      const tail = await chainTail(client, chainKey);
      const seq = (tail?.seq ?? 0) + 1;
      const prevHash = tail?.hash ?? GENESIS_HASH;
      const createdAt = new Date();

      const entry: AuditLog = {
        schemaVersion: AUDIT_SCHEMA_VERSION,
        category,
        action: input.action,
        outcome,
        severity,
        actor,
        target,
        chainKey,
        seq,
        prevHash,
        hash: '',
        createdAt,
      };
      if (metadata !== undefined) entry.metadata = metadata;
      if (context !== undefined) entry.context = context;
      if (tenantId !== undefined) entry.tenantId = tenantId;
      entry.hash = computeEntryHash(entry);

      /** `wait_for_async_insert = 1`: audit rows must be durable before the write
       * resolves — the caller's fail-closed contract depends on it. */
      await client.insert({
        table: AUDIT_TABLE,
        values: [toRow(entry)],
        format: 'JSONEachRow',
        clickhouse_settings: { async_insert: 1, wait_for_async_insert: 1 },
      });
      return entry;
    } catch (err) {
      /**
       * Fail-open by default: a failed write must never block the privileged
       * operation, so it returns null and leaves a structured forensic trail.
       * Callers that require a durable record pass `failClosed` to surface the
       * failure instead.
       */
      logger.error('[auditLog] failed to record audit entry', {
        action: input.action,
        category,
        outcome,
        chainKey,
        tenantId,
        actorId: actor.id ?? null,
        actorType: actor.type,
        targetType: target.type,
        targetId: target.id ?? null,
        err,
      });
      if (options?.failClosed) {
        throw err instanceof Error ? err : new Error('Failed to record audit entry');
      }
      return null;
    }
  }

  async function listAuditLogPage(
    tenantId: string | undefined,
    filters: AuditLogFilters,
  ): Promise<AuditLogPage> {
    const client = getClickHouse();
    if (!client) return { entries: [], total: 0, nextCursor: null };

    const chainKey = auditChainKey(tenantId);
    const limit = clampLimit(filters.limit);
    const { clause, params } = buildFilter(chainKey, filters);

    const cursorSeq =
      typeof filters.cursor === 'number' && Number.isFinite(filters.cursor)
        ? Math.floor(filters.cursor)
        : undefined;
    const offset =
      cursorSeq === undefined && filters.offset && filters.offset > 0
        ? Math.floor(filters.offset)
        : 0;

    const pageParams: Record<string, QueryParam> = { ...params, limit: limit + 1 };
    let pageClause = clause;
    if (cursorSeq !== undefined) {
      pageClause = `${clause} AND seq < {cursor:UInt64}`;
      pageParams.cursor = cursorSeq;
    }
    let pageQuery = `SELECT ${SELECT_COLUMNS} FROM ${AUDIT_TABLE}
WHERE ${pageClause} ORDER BY seq DESC LIMIT {limit:UInt32}`;
    if (offset > 0) {
      pageQuery += ' OFFSET {offset:UInt32}';
      pageParams.offset = offset;
    }

    const [rowsPlusOne, totalRows] = await Promise.all([
      fetchRows<AuditRow>(client, pageQuery, pageParams),
      fetchRows<{ c: string | number }>(
        client,
        `SELECT count() AS c FROM ${AUDIT_TABLE} WHERE ${clause}`,
        params,
      ),
    ]);

    const total = Number(totalRows[0]?.c ?? 0);
    const hasMore = rowsPlusOne.length > limit;
    const rows = hasMore ? rowsPlusOne.slice(0, limit) : rowsPlusOne;
    const nextCursor = hasMore && rows.length > 0 ? Number(rows[rows.length - 1].seq_str) : null;

    return { entries: rows.map(toWire), total, nextCursor };
  }

  async function findAuditLogEntry(
    tenantId: string | undefined,
    id: string,
  ): Promise<AdminAuditLogEntry | null> {
    const seq = Number(id);
    if (!Number.isInteger(seq) || seq < 1) return null;
    const client = getClickHouse();
    if (!client) return null;
    const rows = await fetchRows<AuditRow>(
      client,
      `SELECT ${SELECT_COLUMNS} FROM ${AUDIT_TABLE}
WHERE chain_key = {chainKey:String} AND seq = {seq:UInt64} LIMIT 1`,
      { chainKey: auditChainKey(tenantId), seq },
    );
    return rows.length > 0 ? toWire(rows[0]) : null;
  }

  async function streamAuditLogEntries(
    tenantId: string | undefined,
    filters: Omit<AuditLogFilters, 'offset' | 'limit' | 'cursor'>,
    onEntry: (entry: AdminAuditLogEntry) => void | Promise<void>,
    options?: { isCancelled?: () => boolean; maxRows?: number },
  ): Promise<{ count: number; truncated: boolean }> {
    const client = getClickHouse();
    if (!client) return { count: 0, truncated: false };

    const { clause, params } = buildFilter(auditChainKey(tenantId), filters);
    const query = `SELECT ${SELECT_COLUMNS} FROM ${AUDIT_TABLE} WHERE ${clause} ORDER BY seq DESC`;

    const isCancelled = options?.isCancelled;
    const maxRows = options?.maxRows;
    let count = 0;
    let truncated = false;

    for await (const row of streamQuery(client, query, params)) {
      if (isCancelled?.()) break;
      if (maxRows != null && count >= maxRows) {
        /** The cap fired only because at least one more row exists beyond it, so
         * this is a genuine truncation — an exact-cap match exhausts the stream
         * naturally and never reaches here. */
        truncated = true;
        break;
      }
      await onEntry(toWire(row));
      count++;
    }
    return { count, truncated };
  }

  async function verifyAuditChain(
    tenantId: string | undefined,
    options?: VerifyAuditChainOptions,
  ): Promise<AuditChainVerification> {
    const chainKey = auditChainKey(tenantId);
    const client = getClickHouse();
    if (!client) return { ok: true, chainKey, checked: 0 };

    const query = `SELECT ${SELECT_COLUMNS} FROM ${AUDIT_TABLE} WHERE chain_key = {chainKey:String} ORDER BY seq ASC`;

    const trustedCheckpoint = options?.trustedCheckpoint;
    const isCancelled = options?.isCancelled;
    const maxRows = options?.maxRows;
    let prevHash = GENESIS_HASH;
    let expectedSeq: number | null = null;
    let firstSeq: number | null = null;
    let lastSeq = 0;
    let checked = 0;

    for await (const row of streamQuery(client, query, { chainKey })) {
      const entry = toEntry(row);
      if (isCancelled?.()) {
        return {
          ok: false,
          chainKey,
          checked,
          reason: 'verification cancelled',
          range: firstSeq !== null ? { firstSeq, lastSeq } : undefined,
        };
      }
      if (maxRows != null && checked >= maxRows) {
        return {
          ok: false,
          chainKey,
          checked,
          brokenAt: entry.seq,
          reason: `verification row limit exceeded (${maxRows})`,
          range:
            firstSeq !== null ? { firstSeq, lastSeq } : { firstSeq: entry.seq, lastSeq: entry.seq },
        };
      }
      if (firstSeq === null) {
        firstSeq = entry.seq;
        expectedSeq = entry.seq;
        /**
         * A non-genesis start (firstSeq > 1) means a prefix is gone. Only a
         * matching trusted checkpoint proves it was an authorized retention
         * purge; otherwise this is an attacker deleting the oldest rows, so we
         * must NOT silently trust the first row's prevHash.
         */
        if (entry.seq === 1) {
          prevHash = GENESIS_HASH;
        } else if (
          trustedCheckpoint &&
          trustedCheckpoint.throughSeq === entry.seq - 1 &&
          trustedCheckpoint.prevHash === entry.prevHash
        ) {
          prevHash = entry.prevHash;
        } else {
          return {
            ok: false,
            chainKey,
            checked,
            brokenAt: entry.seq,
            reason: trustedCheckpoint
              ? 'checkpoint mismatch: purged prefix does not match the trusted checkpoint'
              : `non-genesis start at seq ${entry.seq}: prefix purged or deleted (supply a trusted checkpoint to verify)`,
            range: { firstSeq, lastSeq: entry.seq },
          };
        }
      }
      if (entry.seq !== expectedSeq) {
        return {
          ok: false,
          chainKey,
          checked,
          brokenAt: expectedSeq ?? entry.seq,
          reason: `sequence gap: expected ${expectedSeq}, found ${entry.seq}`,
          range: { firstSeq, lastSeq },
        };
      }
      if (entry.prevHash !== prevHash) {
        return {
          ok: false,
          chainKey,
          checked,
          brokenAt: entry.seq,
          reason: 'broken hash link',
          range: { firstSeq, lastSeq },
        };
      }
      if (computeEntryHash(entry) !== entry.hash) {
        return {
          ok: false,
          chainKey,
          checked,
          brokenAt: entry.seq,
          reason: 'hash mismatch',
          range: { firstSeq, lastSeq },
        };
      }
      prevHash = entry.hash;
      lastSeq = entry.seq;
      expectedSeq = entry.seq + 1;
      checked++;
    }

    return {
      ok: true,
      chainKey,
      checked,
      range: firstSeq !== null ? { firstSeq, lastSeq } : undefined,
    };
  }

  async function purgeAuditLogEntries(
    tenantId: string | undefined,
    options: PurgeAuditLogOptions,
  ): Promise<PurgeAuditLogResult> {
    if (!options.confirm) return { deletedCount: 0 };
    if (!(options.before instanceof Date) || Number.isNaN(options.before.getTime())) {
      throw new Error('purgeAuditLogEntries: `before` must be a valid Date');
    }
    const client = getClickHouse();
    if (!client) return { deletedCount: 0 };
    const chainKey = auditChainKey(tenantId);

    /**
     * Translate the date intent into a contiguous `seq` boundary before deleting.
     * `createdAt` is app-generated, so a later `seq` can carry an earlier
     * timestamp; a raw date delete could then remove an interior row and
     * permanently break verification. Instead, find the earliest entry that must
     * be retained (the first by `seq` whose `createdAt` is on/after `before`) and
     * delete only the strictly-lower `seq` prefix. This never deletes past a
     * retained entry, so the remaining chain stays contiguous (it may retain a
     * few old rows, which is safe).
     */
    const retainedRows = await fetchRows<{ seq_str: string }>(
      client,
      `SELECT toString(seq) AS seq_str FROM ${AUDIT_TABLE}
WHERE chain_key = {chainKey:String} AND created_at >= fromUnixTimestamp64Milli({beforeMs:Int64})
ORDER BY seq ASC LIMIT 1`,
      { chainKey, beforeMs: options.before.getTime() },
    );
    const boundary = retainedRows.length > 0 ? Number(retainedRows[0].seq_str) : null;

    const countParams: Record<string, QueryParam> = { chainKey };
    let countClause = 'chain_key = {chainKey:String}';
    if (boundary !== null) {
      countClause += ' AND seq < {boundary:UInt64}';
      countParams.boundary = boundary;
    }
    const countRows = await fetchRows<{ c: string | number }>(
      client,
      `SELECT count() AS c FROM ${AUDIT_TABLE} WHERE ${countClause}`,
      countParams,
    );
    const deletedCount = Number(countRows[0]?.c ?? 0);

    if (deletedCount === 0) {
      return { deletedCount: 0 };
    }

    /**
     * Retention purge is the one path that removes audit rows. A synchronous
     * lightweight `DELETE` (`lightweight_deletes_sync = 2`) so the new chain head
     * read below observes the removal. Tenant isolation is applied via `chainKey`.
     */
    await client.command({
      query: `DELETE FROM ${AUDIT_TABLE} WHERE ${countClause}`,
      query_params: countParams,
      clickhouse_settings: { lightweight_deletes_sync: '2' },
    });

    logger.warn('[auditLog] retention purge executed', {
      chainKey,
      before: options.before.toISOString(),
      deletedCount,
    });

    const newFirst = await fetchRows<{ seq_str: string; prev_hash: string }>(
      client,
      `SELECT toString(seq) AS seq_str, prev_hash FROM ${AUDIT_TABLE}
WHERE chain_key = {chainKey:String} ORDER BY seq ASC LIMIT 1`,
      { chainKey },
    );

    return {
      deletedCount,
      /** Boundary for `verifyAuditChain`: the new earliest entry resumes the
       * chain at `seq`, so the purged prefix ran through `seq - 1` and its last
       * hash is this entry's `prevHash`. Callers persist this to later prove the
       * purge was authorized. */
      checkpoint:
        newFirst.length > 0
          ? { throughSeq: Number(newFirst[0].seq_str) - 1, prevHash: newFirst[0].prev_hash }
          : undefined,
    };
  }

  return {
    recordAuditEntry,
    listAuditLogPage,
    findAuditLogEntry,
    streamAuditLogEntries,
    verifyAuditChain,
    purgeAuditLogEntries,
  };
}
