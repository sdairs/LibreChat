import type { TestSearch } from '~/testing';
import type { RecordAuditEntryInput } from '~/types';

import { createTestSearch } from '~/testing';
import { GENESIS_HASH, PLATFORM_CHAIN_KEY } from '~/methods/auditLog';
import { auditChainKey, createAuditLogMethods } from './auditLog';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

jest.setTimeout(120_000);

let search: TestSearch;
let methods: ReturnType<typeof createAuditLogMethods>;

const ACTOR_ID = 'actor-0001';
const CK_A = auditChainKey('tenant-a');

function baseInput(over: Partial<RecordAuditEntryInput> = {}): RecordAuditEntryInput {
  return {
    action: 'grant.assigned',
    actor: { type: 'user', id: ACTOR_ID, name: 'Alice Admin' },
    target: { type: 'role', id: 'ADMIN', name: 'ADMIN' },
    metadata: { capability: 'manage:users' },
    tenantId: 'tenant-a',
    ...over,
  };
}

async function seed(count: number, over: Partial<RecordAuditEntryInput> = {}): Promise<void> {
  for (let i = 0; i < count; i++) {
    await methods.recordAuditEntry(baseInput({ metadata: { capability: `cap:${i}` }, ...over }));
  }
}

/** Truncates the audit table between tests without recreating the schema. */
async function truncateAudit(): Promise<void> {
  await search.client.command({
    query: 'TRUNCATE TABLE audit_log',
    clickhouse_settings: { wait_end_of_query: 1 },
  });
}

/** Epoch-ms of a chain entry's `created_at`, read straight from ClickHouse. */
async function seqCreatedMs(chainKey: string, seq: number): Promise<number> {
  const rs = await search.client.query({
    query: `SELECT toUnixTimestamp64Milli(created_at) AS ms FROM audit_log
            WHERE chain_key = {ck:String} AND seq = {seq:UInt64}`,
    query_params: { ck: chainKey, seq },
    format: 'JSONEachRow',
  });
  const rows = await rs.json<{ ms: string | number }>();
  return Number(rows[0].ms);
}

/** Overwrites a single column of one row via a synchronous mutation (tampering). */
async function tamperColumn(
  chainKey: string,
  seq: number,
  column: 'actor_name' | 'hash',
  value: string,
): Promise<void> {
  await search.client.command({
    query: `ALTER TABLE audit_log UPDATE ${column} = {v:String}
            WHERE chain_key = {ck:String} AND seq = {seq:UInt64}`,
    query_params: { v: value, ck: chainKey, seq },
    clickhouse_settings: { mutations_sync: '2' },
  });
}

/** Overwrites `created_at` of one row (multi-instance clock-skew simulation). */
async function skewCreatedAt(chainKey: string, seq: number, ms: number): Promise<void> {
  await search.client.command({
    query: `ALTER TABLE audit_log UPDATE created_at = fromUnixTimestamp64Milli({ms:Int64})
            WHERE chain_key = {ck:String} AND seq = {seq:UInt64}`,
    query_params: { ms, ck: chainKey, seq },
    clickhouse_settings: { mutations_sync: '2' },
  });
}

/** Hard-removes a row through a synchronous lightweight delete. */
async function deleteRow(chainKey: string, seq: number): Promise<void> {
  await search.client.command({
    query: `DELETE FROM audit_log WHERE chain_key = {ck:String} AND seq = {seq:UInt64}`,
    query_params: { ck: chainKey, seq },
    clickhouse_settings: { lightweight_deletes_sync: '2' },
  });
}

beforeAll(async () => {
  search = await createTestSearch();
  methods = createAuditLogMethods();
});

afterAll(async () => {
  await search.drop();
});

beforeEach(async () => {
  await truncateAudit();
});

describe('auditLog methods', () => {
  describe('recordAuditEntry', () => {
    it('persists a tenant-scoped entry with denormalized + derived fields', async () => {
      const doc = await methods.recordAuditEntry(baseInput());
      expect(doc).not.toBeNull();
      expect(doc).toMatchObject({
        schemaVersion: 1,
        category: 'grant',
        action: 'grant.assigned',
        outcome: 'success',
        severity: 'info',
        actor: { type: 'user', id: ACTOR_ID, name: 'Alice Admin' },
        target: { type: 'role', id: 'ADMIN', name: 'ADMIN' },
        metadata: { capability: 'manage:users' },
        tenantId: 'tenant-a',
        chainKey: CK_A,
        seq: 1,
        prevHash: GENESIS_HASH,
      });
      expect(doc?.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(doc?.createdAt).toBeInstanceOf(Date);

      const persisted = await methods.findAuditLogEntry('tenant-a', '1');
      expect(persisted).toMatchObject({
        id: '1',
        category: 'grant',
        action: 'grant.assigned',
        actor: { type: 'user', id: ACTOR_ID, name: 'Alice Admin' },
        target: { type: 'role', id: 'ADMIN', name: 'ADMIN' },
        metadata: { capability: 'manage:users' },
        tenantId: 'tenant-a',
        integrity: { seq: 1, prevHash: GENESIS_HASH },
      });
    });

    it('derives a warning severity for non-success outcomes', async () => {
      const doc = await methods.recordAuditEntry(baseInput({ outcome: 'denied' }));
      expect(doc?.outcome).toBe('denied');
      expect(doc?.severity).toBe('warning');
    });

    it('starts each chain at the genesis hash and links subsequent entries', async () => {
      const first = await methods.recordAuditEntry(baseInput());
      const second = await methods.recordAuditEntry(baseInput());
      expect(first?.seq).toBe(1);
      expect(first?.prevHash).toBe(GENESIS_HASH);
      expect(second?.seq).toBe(2);
      expect(second?.prevHash).toBe(first?.hash);
    });

    it('keeps tenant and platform chains independent', async () => {
      await methods.recordAuditEntry(baseInput({ tenantId: 'tenant-a' }));
      await methods.recordAuditEntry(baseInput({ tenantId: 'tenant-b' }));
      const platform = await methods.recordAuditEntry(baseInput({ tenantId: undefined }));

      const a = await methods.listAuditLogPage('tenant-a', {});
      const b = await methods.listAuditLogPage('tenant-b', {});
      expect(a.total).toBe(1);
      expect(a.entries[0].integrity.seq).toBe(1);
      expect(b.total).toBe(1);
      expect(b.entries[0].integrity.seq).toBe(1);
      expect(platform?.seq).toBe(1);
      expect(platform?.chainKey).toBe(PLATFORM_CHAIN_KEY);
      expect(platform?.tenantId).toBeUndefined();
    });

    it('treats a blank tenantId as platform scope (no literal "" stored)', async () => {
      const doc = await methods.recordAuditEntry(baseInput({ tenantId: '   ' }));
      expect(doc?.chainKey).toBe(PLATFORM_CHAIN_KEY);
      expect(doc?.tenantId).toBeUndefined();

      const platform = await methods.listAuditLogPage(undefined, {});
      expect(platform.total).toBe(1);
      expect(platform.entries[0].tenantId).toBeUndefined();
    });

    it('omits metadata/context entirely when empty', async () => {
      const doc = await methods.recordAuditEntry(
        baseInput({ metadata: {}, context: { ip: '', userAgent: undefined } }),
      );
      expect(doc?.metadata).toBeUndefined();
      expect(doc?.context).toBeUndefined();
      const persisted = await methods.findAuditLogEntry('tenant-a', '1');
      expect(persisted?.metadata).toBeUndefined();
      expect(persisted?.context).toBeUndefined();
    });

    it('persists request context when provided', async () => {
      await methods.recordAuditEntry(
        baseInput({ context: { ip: '10.0.0.1', userAgent: 'jest', requestId: 'req-1' } }),
      );
      const persisted = await methods.findAuditLogEntry('tenant-a', '1');
      expect(persisted?.context).toMatchObject({
        ip: '10.0.0.1',
        userAgent: 'jest',
        requestId: 'req-1',
      });
    });

    it('fail-open returns null on write failure; fail-closed throws', async () => {
      const spy = jest
        .spyOn(search.client, 'insert')
        .mockRejectedValueOnce(new Error('boom'))
        .mockRejectedValueOnce(new Error('boom'));

      await expect(methods.recordAuditEntry(baseInput())).resolves.toBeNull();
      await expect(methods.recordAuditEntry(baseInput(), { failClosed: true })).rejects.toThrow(
        'boom',
      );

      spy.mockRestore();
    });
  });

  describe('listAuditLogPage', () => {
    it('returns newest-first entries with total and nextCursor', async () => {
      await seed(3);
      const page = await methods.listAuditLogPage('tenant-a', { limit: 2 });
      expect(page.total).toBe(3);
      expect(page.entries).toHaveLength(2);
      expect(page.entries[0].integrity.seq).toBe(3);
      expect(page.entries[1].integrity.seq).toBe(2);
      expect(page.nextCursor).toBe(2);
    });

    it('paginates by keyset cursor without duplicating rows under concurrent appends', async () => {
      await seed(4);
      const page1 = await methods.listAuditLogPage('tenant-a', { limit: 2 });
      const seenIds = new Set(page1.entries.map((e) => e.id));
      // a new entry lands at the head between page fetches
      await methods.recordAuditEntry(baseInput());
      const page2 = await methods.listAuditLogPage('tenant-a', {
        limit: 2,
        cursor: page1.nextCursor ?? undefined,
      });
      for (const entry of page2.entries) {
        expect(seenIds.has(entry.id)).toBe(false);
      }
      expect(page2.entries.map((e) => e.integrity.seq)).toEqual([2, 1]);
      expect(page2.nextCursor).toBeNull();
    });

    it('supports offset pagination', async () => {
      await seed(3);
      const page = await methods.listAuditLogPage('tenant-a', { limit: 1, offset: 1 });
      expect(page.entries[0].integrity.seq).toBe(2);
    });

    it('isolates tenants', async () => {
      await methods.recordAuditEntry(baseInput({ tenantId: 'tenant-a' }));
      await methods.recordAuditEntry(baseInput({ tenantId: 'tenant-b' }));
      const page = await methods.listAuditLogPage('tenant-a', {});
      expect(page.total).toBe(1);
      expect(page.entries[0].tenantId).toBe('tenant-a');
    });

    it('filters by action, outcome, severity, and actorType', async () => {
      await methods.recordAuditEntry(baseInput({ action: 'grant.assigned' }));
      await methods.recordAuditEntry(baseInput({ action: 'grant.removed', outcome: 'denied' }));

      expect(
        (await methods.listAuditLogPage('tenant-a', { action: ['grant.removed'] })).total,
      ).toBe(1);
      expect((await methods.listAuditLogPage('tenant-a', { outcome: ['denied'] })).total).toBe(1);
      expect((await methods.listAuditLogPage('tenant-a', { severity: ['warning'] })).total).toBe(1);
      expect((await methods.listAuditLogPage('tenant-a', { actorType: 'user' })).total).toBe(2);
      expect((await methods.listAuditLogPage('tenant-a', { actorType: 'agent' })).total).toBe(0);
    });

    it('substring-matches actorQuery, targetQuery, and capability case-insensitively', async () => {
      await methods.recordAuditEntry(
        baseInput({
          actor: { type: 'user', id: ACTOR_ID, name: 'Alice Admin' },
          target: { type: 'role', id: 'ADMIN', name: 'ADMIN' },
          metadata: { capability: 'manage:users' },
        }),
      );
      expect((await methods.listAuditLogPage('tenant-a', { actorQuery: 'alice' })).total).toBe(1);
      expect((await methods.listAuditLogPage('tenant-a', { targetQuery: 'admin' })).total).toBe(1);
      expect((await methods.listAuditLogPage('tenant-a', { capability: 'manage' })).total).toBe(1);
      expect((await methods.listAuditLogPage('tenant-a', { actorQuery: 'zzz' })).total).toBe(0);
    });

    it('filters by date window', async () => {
      await seed(2);
      const future = new Date(Date.now() + 60_000);
      const past = new Date(Date.now() - 60_000);
      expect((await methods.listAuditLogPage('tenant-a', { from: past, to: future })).total).toBe(
        2,
      );
      expect((await methods.listAuditLogPage('tenant-a', { from: future })).total).toBe(0);
    });
  });

  describe('findAuditLogEntry', () => {
    it('returns a single entry scoped to its tenant', async () => {
      const doc = await methods.recordAuditEntry(baseInput());
      const id = String(doc!.seq);
      const found = await methods.findAuditLogEntry('tenant-a', id);
      expect(found?.id).toBe(id);
      expect(found?.integrity.seq).toBe(1);
      // seq 1 does not exist on tenant-b's (empty) chain
      expect(await methods.findAuditLogEntry('tenant-b', id)).toBeNull();
    });

    it('returns null for a non-numeric id', async () => {
      expect(await methods.findAuditLogEntry('tenant-a', 'not-an-id')).toBeNull();
    });
  });

  describe('streamAuditLogEntries', () => {
    it('streams all matching rows newest-first', async () => {
      await seed(3);
      const seen: number[] = [];
      const { count, truncated } = await methods.streamAuditLogEntries('tenant-a', {}, (e) => {
        seen.push(e.integrity.seq);
      });
      expect(count).toBe(3);
      expect(truncated).toBe(false);
      expect(seen).toEqual([3, 2, 1]);
    });

    it('honors isCancelled and reports truncation only when the cap cuts rows off', async () => {
      await seed(5);
      const cancelled = await methods.streamAuditLogEntries('tenant-a', {}, () => {}, {
        isCancelled: () => true,
      });
      expect(cancelled.count).toBe(0);

      const capped = await methods.streamAuditLogEntries('tenant-a', {}, () => {}, { maxRows: 2 });
      expect(capped.count).toBe(2);
      expect(capped.truncated).toBe(true);

      // exact-cap match exhausts naturally and is NOT truncated
      const exact = await methods.streamAuditLogEntries('tenant-a', {}, () => {}, { maxRows: 5 });
      expect(exact.count).toBe(5);
      expect(exact.truncated).toBe(false);
    });
  });

  describe('verifyAuditChain', () => {
    it('verifies an intact chain', async () => {
      await seed(4);
      const result = await methods.verifyAuditChain('tenant-a');
      expect(result.ok).toBe(true);
      expect(result.checked).toBe(4);
      expect(result.range).toEqual({ firstSeq: 1, lastSeq: 4 });
    });

    it('reports ok for an empty chain', async () => {
      const result = await methods.verifyAuditChain('tenant-a');
      expect(result.ok).toBe(true);
      expect(result.checked).toBe(0);
    });

    it('stops verification when the caller cancels', async () => {
      await seed(3);
      const result = await methods.verifyAuditChain('tenant-a', { isCancelled: () => true });
      expect(result.ok).toBe(false);
      expect(result.checked).toBe(0);
      expect(result.reason).toBe('verification cancelled');
    });

    it('bounds verification when rows exceed the configured cap', async () => {
      await seed(3);
      const result = await methods.verifyAuditChain('tenant-a', { maxRows: 2 });
      expect(result.ok).toBe(false);
      expect(result.checked).toBe(2);
      expect(result.brokenAt).toBe(3);
      expect(result.reason).toMatch(/row limit exceeded/);
    });

    it('allows an exact-cap verification to complete', async () => {
      await seed(2);
      const result = await methods.verifyAuditChain('tenant-a', { maxRows: 2 });
      expect(result.ok).toBe(true);
      expect(result.checked).toBe(2);
    });

    it('detects a tampered field (hash mismatch)', async () => {
      await seed(3);
      await tamperColumn(CK_A, 2, 'actor_name', 'Mallory');
      const result = await methods.verifyAuditChain('tenant-a');
      expect(result.ok).toBe(false);
      expect(result.brokenAt).toBe(2);
      expect(result.reason).toBe('hash mismatch');
    });

    it('detects a deleted entry (sequence gap)', async () => {
      await seed(3);
      await deleteRow(CK_A, 2);
      const result = await methods.verifyAuditChain('tenant-a');
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/sequence gap/);
    });

    it('detects a forged hash link', async () => {
      await seed(3);
      await tamperColumn(CK_A, 2, 'hash', 'f'.repeat(64));
      const result = await methods.verifyAuditChain('tenant-a');
      expect(result.ok).toBe(false);
      expect(result.brokenAt).toBe(2);
    });

    it('does not silently trust a deleted prefix without a checkpoint', async () => {
      await seed(3);
      await deleteRow(CK_A, 1);
      const result = await methods.verifyAuditChain('tenant-a');
      expect(result.ok).toBe(false);
      expect(result.brokenAt).toBe(2);
      expect(result.reason).toMatch(/non-genesis|prefix/);
    });

    it('rejects a checkpoint that does not match the remaining chain', async () => {
      await seed(3);
      await deleteRow(CK_A, 1);
      const result = await methods.verifyAuditChain('tenant-a', {
        trustedCheckpoint: { throughSeq: 1, prevHash: 'f'.repeat(64) },
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/checkpoint mismatch/);
    });
  });

  describe('purgeAuditLogEntries', () => {
    it('is a no-op unless confirmed', async () => {
      await seed(2);
      const result = await methods.purgeAuditLogEntries('tenant-a', {
        before: new Date(Date.now() + 60_000),
        confirm: false,
      });
      expect(result.deletedCount).toBe(0);
      expect((await methods.listAuditLogPage('tenant-a', {})).total).toBe(2);
    });

    it('purges a prefix and leaves the chain verifiable from a checkpoint', async () => {
      // space writes so createdAt is strictly increasing for a deterministic cutoff
      for (let i = 0; i < 4; i++) {
        await methods.recordAuditEntry(baseInput());
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const cutoff = new Date(await seqCreatedMs(CK_A, 3));

      const result = await methods.purgeAuditLogEntries('tenant-a', {
        before: cutoff,
        confirm: true,
      });
      expect(result.deletedCount).toBeGreaterThanOrEqual(1);
      expect(result.checkpoint?.throughSeq).toBeGreaterThanOrEqual(1);

      // Without the checkpoint, the now non-genesis start is flagged, not trusted.
      const unverified = await methods.verifyAuditChain('tenant-a');
      expect(unverified.ok).toBe(false);

      // With the checkpoint the purge returned, the shorter chain verifies.
      const verified = await methods.verifyAuditChain('tenant-a', {
        trustedCheckpoint: result.checkpoint,
      });
      expect(verified.ok).toBe(true);
      expect(verified.range?.firstSeq).toBeGreaterThan(1);
    });

    it('purges only a contiguous seq prefix under createdAt clock skew', async () => {
      for (let i = 0; i < 4; i++) {
        await methods.recordAuditEntry(baseInput());
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const fourthMs = await seqCreatedMs(CK_A, 4);
      // simulate multi-instance clock skew: the earliest seq carries a late timestamp
      await skewCreatedAt(CK_A, 1, fourthMs + 60_000);
      // a naive `createdAt < before` delete would drop interior rows (seq 2 & 3)
      // while keeping seq 1, creating a gap — the seq-boundary purge must refuse,
      // since seq 1 (the lowest seq) is now within the retention window.
      const result = await methods.purgeAuditLogEntries('tenant-a', {
        before: new Date(fourthMs),
        confirm: true,
      });
      expect(result.deletedCount).toBe(0);
      const remaining = await methods.listAuditLogPage('tenant-a', {});
      expect(remaining.entries.map((e) => e.integrity.seq).sort((a, b) => a - b)).toEqual([
        1, 2, 3, 4,
      ]);
    });

    it('does not mint a checkpoint when a confirmed purge removed nothing', async () => {
      await seed(2);
      const result = await methods.purgeAuditLogEntries('tenant-a', {
        // cutoff before every entry → nothing matches → no authorized prefix
        before: new Date(Date.now() - 60_000),
        confirm: true,
      });
      expect(result.deletedCount).toBe(0);
      expect(result.checkpoint).toBeUndefined();
    });
  });
});
