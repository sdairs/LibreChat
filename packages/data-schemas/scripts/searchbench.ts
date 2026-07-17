/**
 * P5.7 scale validation (plans/p5-design.md §7.3).
 *
 * Loads a synthetic ~1M-message search corpus into a throwaway ClickHouse database on the local
 * server, then benchmarks the production search + reconciliation query shapes and reports
 * p50/p95/p99 against the memo acceptance thresholds (search p95 <= 150ms, p50 <= 50ms; reconcile
 * aggregate <= 5s). Standalone against `@clickhouse/client` (no PG/drizzle dependency); the DDL and
 * query strings are copied verbatim from `src/clickhouse/{ddl,queries,reconcile}.ts` so the numbers
 * describe the exact production shapes.
 *
 * Run: `node_modules/.bin/tsx packages/data-schemas/scripts/searchbench.ts`
 * Env: CLICKHOUSE_URL (default http://localhost:8123), CLICKHOUSE_USER (default),
 *      CLICKHOUSE_PASSWORD (''), BENCH_DB (p5_searchbench), BENCH_USERS (200),
 *      BENCH_MSGS_PER_USER (5000), BENCH_ITERS (100), BENCH_KEEP (leave the db in place).
 */
import { createClient } from '@clickhouse/client';
import type { ClickHouseClient } from '@clickhouse/client';

const URL = process.env.CLICKHOUSE_URL ?? 'http://localhost:8123';
const USER = process.env.CLICKHOUSE_USER ?? 'default';
const PASSWORD = process.env.CLICKHOUSE_PASSWORD ?? '';
const DB = process.env.BENCH_DB ?? 'p5_searchbench';
const USERS = Number(process.env.BENCH_USERS ?? 200);
const MSGS_PER_USER = Number(process.env.BENCH_MSGS_PER_USER ?? 5000);
const CONVOS_PER_USER = Math.max(1, Math.round(MSGS_PER_USER / 20));
const ITERS = Number(process.env.BENCH_ITERS ?? 100);
const INSERT_BATCH = 10_000;
const HIT_LIMIT = 100;
const TENANT = '';
const TOMBSTONE_RATE = 0.05;

/** Marker terms with a known per-user selectivity, plus a filler vocabulary for realistic texts. */
const TERMS = {
  common: 'zephyrterm',
  medium: 'quasarterm',
  rare: 'obeliskterm',
} as const;
type TermClass = keyof typeof TERMS;
const CLASS_PROB: Record<TermClass, number> = { common: 0.5, medium: 0.05, rare: 0.001 };

const FILLER =
  `time person year way day thing man world life hand part child eye woman place work week case point government company number group problem fact model system report policy market value process result account service project design method demand supply level target detail volume pattern sample factor signal channel session cluster vector matrix index token stream buffer socket handler request response payload record schema query filter cursor batch replica shard tenant search message convo title sender agent prompt memory ledger balance session audit action outcome severity actor target request session metadata`
    .split(/\s+/);

function pick<T>(arr: readonly T[]): T {
  return arr[(Math.random() * arr.length) | 0];
}

/** Builds a ~40-word body, injecting each marker term at its class probability. */
function makeText(words: number): string {
  const out: string[] = [];
  for (let i = 0; i < words; i++) {
    out.push(pick(FILLER));
  }
  if (Math.random() < CLASS_PROB.common) out.push(TERMS.common);
  if (Math.random() < CLASS_PROB.medium) out.push(TERMS.medium);
  if (Math.random() < CLASS_PROB.rare) out.push(TERMS.rare);
  return out.join(' ');
}

function uuid(): string {
  return crypto.randomUUID();
}

function isoAt(msAgo: number): string {
  return new Date(Date.now() - msAgo).toISOString();
}

interface MessageRow {
  message_id: string;
  conversation_id: string;
  user_id: string;
  tenant_id: string;
  sender: string;
  text: string;
  updated_at: string;
  is_deleted: 0 | 1;
}

interface ConvoRow {
  conversation_id: string;
  user_id: string;
  tenant_id: string;
  title: string;
  tags: string[];
  updated_at: string;
  is_deleted: 0 | 1;
}

const DAY_MS = 86_400_000;
const RANGE_MS = 180 * DAY_MS;

async function insertBatch<T>(client: ClickHouseClient, table: string, rows: T[]): Promise<void> {
  await client.insert({
    table,
    values: rows,
    format: 'JSONEachRow',
    clickhouse_settings: { async_insert: 1, wait_for_async_insert: 1 },
  });
}

/** Generates + loads the corpus; returns the user ids for query targeting. */
async function load(client: ClickHouseClient): Promise<string[]> {
  const userIds: string[] = [];
  let msgBatch: MessageRow[] = [];
  let convoBatch: ConvoRow[] = [];
  let totalMsgRows = 0;
  let totalTombstones = 0;
  let totalConvoRows = 0;

  const flushMsgs = async () => {
    if (msgBatch.length === 0) return;
    await insertBatch(client, `${DB}.messages_search`, msgBatch);
    msgBatch = [];
  };
  const flushConvos = async () => {
    if (convoBatch.length === 0) return;
    await insertBatch(client, `${DB}.convos_search`, convoBatch);
    convoBatch = [];
  };

  for (let u = 0; u < USERS; u++) {
    const userId = uuid();
    userIds.push(userId);

    const convoIds: string[] = [];
    for (let c = 0; c < CONVOS_PER_USER; c++) {
      const convoId = uuid();
      convoIds.push(convoId);
      convoBatch.push({
        conversation_id: convoId,
        user_id: userId,
        tenant_id: TENANT,
        title: makeText(6),
        tags: [],
        updated_at: isoAt((Math.random() * RANGE_MS) | 0),
        is_deleted: 0,
      });
      totalConvoRows++;
      if (convoBatch.length >= INSERT_BATCH) await flushConvos();
    }

    for (let m = 0; m < MSGS_PER_USER; m++) {
      const messageId = uuid();
      const convoId = pick(convoIds);
      const t0 = (Math.random() * RANGE_MS) | 0;
      msgBatch.push({
        message_id: messageId,
        conversation_id: convoId,
        user_id: userId,
        tenant_id: TENANT,
        sender: Math.random() < 0.5 ? 'User' : 'assistant',
        text: makeText(40),
        updated_at: isoAt(t0),
        is_deleted: 0,
      });
      totalMsgRows++;
      if (Math.random() < TOMBSTONE_RATE) {
        msgBatch.push({
          message_id: messageId,
          conversation_id: convoId,
          user_id: userId,
          tenant_id: TENANT,
          sender: '',
          text: '',
          updated_at: isoAt(Math.max(0, t0 - DAY_MS)),
          is_deleted: 1,
        });
        totalMsgRows++;
        totalTombstones++;
      }
      if (msgBatch.length >= INSERT_BATCH) await flushMsgs();
    }
    if ((u + 1) % 25 === 0) {
      process.stdout.write(`  loaded ${u + 1}/${USERS} users (${totalMsgRows} message rows)\n`);
    }
  }
  await flushMsgs();
  await flushConvos();
  process.stdout.write(
    `  corpus: ${totalMsgRows} message rows (${totalTombstones} tombstones), ` +
      `${totalConvoRows} convo rows, ${USERS} users\n`,
  );
  return userIds;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

interface Stats {
  p50: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
}

function stats(samples: number[]): Stats {
  const s = [...samples].sort((a, b) => a - b);
  return {
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    min: s[0],
    max: s[s.length - 1],
  };
}

async function timeIt(fn: () => Promise<unknown>): Promise<number> {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}

const CLASSES: TermClass[] = ['common', 'medium', 'rare'];

/** Production §5 message id-lookup (FINAL). */
function messageQueryFinal(client: ClickHouseClient, userId: string, q: string) {
  return () =>
    client
      .query({
        query: `SELECT message_id AS id FROM ${DB}.messages_search FINAL
WHERE tenant_id = {t:String} AND user_id = {u:UUID} AND hasAnyTokens(lowerUTF8(text), lowerUTF8({q:String}))
ORDER BY updated_at DESC
LIMIT {n:UInt32}`,
        query_params: { t: TENANT, u: userId, q, n: HIT_LIMIT },
        format: 'JSONEachRow',
      })
      .then((rs) => rs.json());
}

/** Mitigation-ladder variant: drop FINAL, dedupe app-side by (message_id, argMax(updated_at)). */
function messageQueryNoFinal(client: ClickHouseClient, userId: string, q: string) {
  return () =>
    client
      .query({
        query: `SELECT message_id AS id, argMax(is_deleted, updated_at) AS del, max(updated_at) AS u
FROM ${DB}.messages_search
WHERE tenant_id = {t:String} AND user_id = {u:UUID} AND hasAnyTokens(lowerUTF8(text), lowerUTF8({q:String}))
GROUP BY message_id
HAVING del = 0
ORDER BY u DESC
LIMIT {n:UInt32}`,
        query_params: { t: TENANT, u: userId, q, n: HIT_LIMIT },
        format: 'JSONEachRow',
      })
      .then((rs) => rs.json());
}

/** Production §5 convo id-lookup (FINAL). */
function convoQueryFinal(client: ClickHouseClient, userId: string, q: string) {
  return () =>
    client
      .query({
        query: `SELECT conversation_id AS id FROM ${DB}.convos_search FINAL
WHERE tenant_id = {t:String} AND user_id = {u:UUID} AND hasAnyTokens(lowerUTF8(title), lowerUTF8({q:String}))
ORDER BY updated_at DESC
LIMIT {n:UInt32}`,
        query_params: { t: TENANT, u: userId, q, n: HIT_LIMIT },
        format: 'JSONEachRow',
      })
      .then((rs) => rs.json());
}

/** §4 reconciliation aggregate over one table (FINAL). */
function reconcileAggregate(client: ClickHouseClient, table: string) {
  return () =>
    client
      .query({
        query: `SELECT tenant_id, user_id, count() AS n, toUnixTimestamp64Milli(max(updated_at)) AS max_u
FROM ${DB}.${table} FINAL
GROUP BY tenant_id, user_id`,
        format: 'JSONEachRow',
      })
      .then((rs) => rs.json());
}

async function benchSearch(
  client: ClickHouseClient,
  userIds: string[],
  build: (c: ClickHouseClient, u: string, q: string) => () => Promise<unknown>,
): Promise<{ overall: Stats; perClass: Record<TermClass, Stats> }> {
  for (let i = 0; i < 5; i++) {
    await build(client, pick(userIds), TERMS.common)();
  }
  const all: number[] = [];
  const byClass: Record<TermClass, number[]> = { common: [], medium: [], rare: [] };
  for (let i = 0; i < ITERS; i++) {
    const cls = CLASSES[i % CLASSES.length];
    const ms = await timeIt(build(client, pick(userIds), TERMS[cls]));
    all.push(ms);
    byClass[cls].push(ms);
  }
  return {
    overall: stats(all),
    perClass: { common: stats(byClass.common), medium: stats(byClass.medium), rare: stats(byClass.rare) },
  };
}

async function benchAggregate(client: ClickHouseClient, table: string): Promise<Stats> {
  await reconcileAggregate(client, table)();
  const samples: number[] = [];
  const n = Math.min(20, ITERS);
  for (let i = 0; i < n; i++) {
    samples.push(await timeIt(reconcileAggregate(client, table)));
  }
  return stats(samples);
}

function fmt(s: Stats): string {
  const r = (n: number) => n.toFixed(1);
  return `p50=${r(s.p50)}ms  p95=${r(s.p95)}ms  p99=${r(s.p99)}ms  (min=${r(s.min)}  max=${r(s.max)})`;
}

// Production DDL, copied verbatim from src/clickhouse/ddl.ts (schema fidelity).
function ddl(): string[] {
  return [
    `CREATE DATABASE IF NOT EXISTS ${DB}`,
    `CREATE TABLE IF NOT EXISTS ${DB}.messages_search
(
    message_id      UUID,
    conversation_id UUID,
    user_id         UUID,
    tenant_id       LowCardinality(String) DEFAULT '',
    sender          LowCardinality(String),
    text            String,
    updated_at      DateTime64(3),
    is_deleted      UInt8 DEFAULT 0,
    INDEX idx_text text TYPE text(tokenizer = splitByNonAlpha) GRANULARITY 1
)
ENGINE = ReplacingMergeTree(updated_at, is_deleted)
ORDER BY (tenant_id, user_id, conversation_id, message_id)`,
    `CREATE TABLE IF NOT EXISTS ${DB}.convos_search
(
    conversation_id UUID,
    user_id         UUID,
    tenant_id       LowCardinality(String) DEFAULT '',
    title           String,
    tags            Array(String),
    updated_at      DateTime64(3),
    is_deleted      UInt8 DEFAULT 0,
    INDEX idx_title title TYPE text(tokenizer = splitByNonAlpha) GRANULARITY 1
)
ENGINE = ReplacingMergeTree(updated_at, is_deleted)
ORDER BY (tenant_id, user_id, conversation_id)`,
  ];
}

async function main(): Promise<void> {
  const client = createClient({
    url: URL,
    username: USER,
    password: PASSWORD,
    application: 'librechat-searchbench',
    clickhouse_settings: { date_time_input_format: 'best_effort' },
  });

  process.stdout.write(`searchbench → ${URL} db=${DB}\n`);
  await client.command({ query: `DROP DATABASE IF EXISTS ${DB}`, clickhouse_settings: { wait_end_of_query: 1 } });
  for (const q of ddl()) {
    await client.command({ query: q, clickhouse_settings: { wait_end_of_query: 1 } });
  }

  process.stdout.write('loading corpus…\n');
  const t0 = performance.now();
  const userIds = await load(client);
  process.stdout.write(`  load done in ${((performance.now() - t0) / 1000).toFixed(1)}s\n\n`);

  const msgFinal = await benchSearch(client, userIds, messageQueryFinal);
  const convoFinal = await benchSearch(client, userIds, convoQueryFinal);
  const reconMsgs = await benchAggregate(client, 'messages_search');
  const reconConvos = await benchAggregate(client, 'convos_search');
  const msgNoFinal = await benchSearch(client, userIds, messageQueryNoFinal);

  process.stdout.write('\n=== RESULTS ===\n');
  process.stdout.write(`message search (FINAL)   ${fmt(msgFinal.overall)}\n`);
  process.stdout.write(`  common  ${fmt(msgFinal.perClass.common)}\n`);
  process.stdout.write(`  medium  ${fmt(msgFinal.perClass.medium)}\n`);
  process.stdout.write(`  rare    ${fmt(msgFinal.perClass.rare)}\n`);
  process.stdout.write(`convo search (FINAL)     ${fmt(convoFinal.overall)}\n`);
  process.stdout.write(`message search (no-FINAL dedup)  ${fmt(msgNoFinal.overall)}\n`);
  process.stdout.write(`  common  ${fmt(msgNoFinal.perClass.common)}\n`);
  process.stdout.write(`  medium  ${fmt(msgNoFinal.perClass.medium)}\n`);
  process.stdout.write(`  rare    ${fmt(msgNoFinal.perClass.rare)}\n`);
  process.stdout.write(`reconcile agg messages   ${fmt(reconMsgs)}\n`);
  process.stdout.write(`reconcile agg convos     ${fmt(reconConvos)}\n`);

  const searchPass = msgFinal.overall.p95 <= 150 && msgFinal.overall.p50 <= 50 &&
    convoFinal.overall.p95 <= 150 && convoFinal.overall.p50 <= 50;
  const reconPass = reconMsgs.p95 <= 5000 && reconConvos.p95 <= 5000;
  process.stdout.write(`\nACCEPTANCE search(p95<=150,p50<=50)=${searchPass} recon(p95<=5s)=${reconPass}\n`);

  process.stdout.write(JSON.stringify({
    corpus: { users: USERS, msgsPerUser: MSGS_PER_USER, iters: ITERS },
    msgFinal, convoFinal, msgNoFinal, reconMsgs, reconConvos, searchPass, reconPass,
  }) + '\n');

  if (!process.env.BENCH_KEEP) {
    await client.command({ query: `DROP DATABASE IF EXISTS ${DB}`, clickhouse_settings: { wait_end_of_query: 1 } });
    process.stdout.write(`dropped ${DB}\n`);
  }
  await client.close();
}

main().catch((err) => {
  process.stderr.write(String(err?.stack ?? err) + '\n');
  process.exit(1);
});
