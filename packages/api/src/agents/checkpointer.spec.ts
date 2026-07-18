import {
  resolveCheckpointerConfig,
  getApprovalTtlMs,
  getAgentCheckpointer,
  deleteAgentCheckpoint,
  DEFAULT_CHECKPOINT_TTL_SECONDS,
  __resetCheckpointerForTests,
  __setCheckpointerConnectionForTests,
} from './checkpointer';

const savedEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  MIGRATE_DATABASE_URL: process.env.MIGRATE_DATABASE_URL,
};

beforeEach(async () => {
  // No injected connection and no DATABASE_URL ⇒ the durable saver is never built here, so
  // these unit tests exercise config resolution and the memory/no-connection fallbacks only
  // (the real Postgres saver is covered by checkpointer.integration.spec.ts).
  __setCheckpointerConnectionForTests(undefined);
  delete process.env.DATABASE_URL;
  delete process.env.MIGRATE_DATABASE_URL;
  await __resetCheckpointerForTests();
});

afterAll(() => {
  process.env.DATABASE_URL = savedEnv.DATABASE_URL;
  process.env.MIGRATE_DATABASE_URL = savedEnv.MIGRATE_DATABASE_URL;
});

describe('resolveCheckpointerConfig', () => {
  test('applies defaults when nothing is configured', () => {
    expect(resolveCheckpointerConfig(undefined)).toEqual({
      type: 'postgres',
      ttlSeconds: DEFAULT_CHECKPOINT_TTL_SECONDS,
    });
  });

  test('honors explicit type and ttl overrides', () => {
    expect(resolveCheckpointerConfig({ type: 'memory', ttl: 60 })).toEqual({
      type: 'memory',
      ttlSeconds: 60,
    });
  });

  test('falls back to the default ttl for non-positive values', () => {
    expect(resolveCheckpointerConfig({ ttl: 0 }).ttlSeconds).toBe(DEFAULT_CHECKPOINT_TTL_SECONDS);
    expect(resolveCheckpointerConfig({ ttl: -5 }).ttlSeconds).toBe(DEFAULT_CHECKPOINT_TTL_SECONDS);
  });
});

describe('getApprovalTtlMs', () => {
  test('converts the resolved ttl to milliseconds', () => {
    expect(getApprovalTtlMs(undefined)).toBe(DEFAULT_CHECKPOINT_TTL_SECONDS * 1000);
    expect(getApprovalTtlMs({ ttl: 60 })).toBe(60_000);
  });
});

describe('getAgentCheckpointer', () => {
  test('returns undefined for the in-memory type (SDK MemorySaver fallback)', async () => {
    await expect(getAgentCheckpointer({ type: 'memory' })).resolves.toBeUndefined();
  });

  test('returns undefined when Postgres is not configured (no DATABASE_URL)', async () => {
    await expect(getAgentCheckpointer(undefined)).resolves.toBeUndefined();
  });
});

describe('deleteAgentCheckpoint', () => {
  test('is a no-op (no throw) for a missing threadId', async () => {
    await expect(deleteAgentCheckpoint(undefined)).resolves.toBeUndefined();
  });

  test('is a no-op (no throw) when no durable saver is available', async () => {
    await expect(deleteAgentCheckpoint('conversation-1')).resolves.toBeUndefined();
  });
});
