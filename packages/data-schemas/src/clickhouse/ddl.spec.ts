import type { TestSearch } from '../testing/search';
import { createTestSearch } from '../testing/search';
import { ensureSearchSchema } from './ddl';

interface TableRow {
  name: string;
  engine: string;
  sorting_key: string;
}

interface IndexRow {
  table: string;
  name: string;
  type: string;
}

interface IndexDefRow {
  table: string;
  name: string;
  type_full: string;
}

let search: TestSearch;

beforeAll(async () => {
  search = await createTestSearch();
});

afterAll(async () => {
  await search.drop();
});

async function tables(): Promise<TableRow[]> {
  const rs = await search.client.query({
    query: `SELECT name, engine, sorting_key FROM system.tables
            WHERE database = {db:String} ORDER BY name`,
    query_params: { db: search.name },
    format: 'JSONEachRow',
  });
  return rs.json<TableRow>();
}

async function indices(): Promise<IndexRow[]> {
  const rs = await search.client.query({
    query: `SELECT table, name, type FROM system.data_skipping_indices
            WHERE database = {db:String} ORDER BY table, name`,
    query_params: { db: search.name },
    format: 'JSONEachRow',
  });
  return rs.json<IndexRow>();
}

async function indexDefs(): Promise<IndexDefRow[]> {
  const rs = await search.client.query({
    query: `SELECT table, name, type_full FROM system.data_skipping_indices
            WHERE database = {db:String} ORDER BY table, name`,
    query_params: { db: search.name },
    format: 'JSONEachRow',
  });
  return rs.json<IndexDefRow>();
}

describe('ensureSearchSchema (real ClickHouse harness)', () => {
  it('creates the search tables (ReplacingMergeTree, tenant-first keys) and the audit_log table (MergeTree, chain-keyed)', async () => {
    const rows = await tables();
    expect(rows).toEqual([
      {
        name: 'audit_log',
        engine: 'MergeTree',
        sorting_key: 'chain_key, seq',
      },
      {
        name: 'convos_search',
        engine: 'ReplacingMergeTree',
        sorting_key: 'tenant_id, user_id, conversation_id',
      },
      {
        name: 'messages_search',
        engine: 'ReplacingMergeTree',
        sorting_key: 'tenant_id, user_id, conversation_id, message_id',
      },
    ]);
  });

  it('creates the text skip-indices on both tables', async () => {
    const rows = await indices();
    expect(rows).toEqual([
      { table: 'convos_search', name: 'idx_title', type: 'text' },
      { table: 'messages_search', name: 'idx_text', type: 'text' },
    ]);
  });

  it('defines both text indexes with a lowerUTF8 case-folding preprocessor', async () => {
    const defs = await indexDefs();
    expect(defs).toEqual([
      {
        table: 'convos_search',
        name: 'idx_title',
        type_full: 'text(tokenizer = splitByNonAlpha, preprocessor = lowerUTF8(title))',
      },
      {
        table: 'messages_search',
        name: 'idx_text',
        type_full: 'text(tokenizer = splitByNonAlpha, preprocessor = lowerUTF8(text))',
      },
    ]);
  });

  it('is idempotent — a second run against the existing database is a no-op', async () => {
    await expect(ensureSearchSchema(search.name)).resolves.toBeUndefined();
    const rows = await tables();
    expect(rows.map((r) => r.name)).toEqual(['audit_log', 'convos_search', 'messages_search']);
  });

  it('evolves a legacy preprocessor-less text index in place on the next ensureSearchSchema', async () => {
    await search.client.command({
      query: `DROP TABLE IF EXISTS ${search.name}.messages_search`,
      clickhouse_settings: { wait_end_of_query: 1 },
    });
    await search.client.command({
      query: `CREATE TABLE ${search.name}.messages_search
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
      clickhouse_settings: { wait_end_of_query: 1 },
    });

    const legacy = (await indexDefs()).find((d) => d.name === 'idx_text');
    expect(legacy?.type_full).not.toContain('preprocessor');

    await ensureSearchSchema(search.name);

    const migrated = (await indexDefs()).find((d) => d.name === 'idx_text');
    expect(migrated?.type_full).toBe(
      'text(tokenizer = splitByNonAlpha, preprocessor = lowerUTF8(text))',
    );
  });

  it('rejects an invalid database identifier before touching the server', async () => {
    await expect(ensureSearchSchema('bad-name; DROP')).rejects.toThrow(
      /invalid database identifier/,
    );
  });
});
