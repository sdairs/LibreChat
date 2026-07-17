import mongoose from 'mongoose';
import { and, eq } from 'drizzle-orm';

import type { TestDb } from '~/testing';

import { createTestDb, truncateAllTables } from '~/testing';
import { createSkillSyncMethods } from './skillSync';
import { runAsSystem } from '~/config/tenantContext';
import { encryptV2, decryptV2 } from '~/crypto';
import { skillSyncCredentials } from '~/db/schema';
import { setDbForTests } from '~/db';

jest.mock('~/crypto', () => ({
  encryptV2: jest.fn(async (value: string) => `encrypted:${value}`),
  decryptV2: jest.fn(async (value: string) => value.replace(/^encrypted:/, '')),
}));

let t: TestDb;
let methods: ReturnType<typeof createSkillSyncMethods>;

/** Runs an op in a cross-tenant system context so RLS never hides rows written with an explicit tenant. */
const asSystem = <T>(fn: () => Promise<T>): Promise<T> => runAsSystem(fn);

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createSkillSyncMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  jest.clearAllMocks();
});

describe('createSkillSyncMethods', () => {
  it('encrypts GitHub tokens and never exposes stored token material in summaries', async () => {
    const summary = await methods.upsertSkillSyncCredential({
      provider: 'github',
      credentialKey: 'github-skills-prod',
      token: 'ghp_secret',
    });
    expect(encryptV2).toHaveBeenCalledWith('ghp_secret');
    expect(summary).toMatchObject({
      provider: 'github',
      credentialKey: 'github-skills-prod',
      credentialPresent: true,
    });
    expect(JSON.stringify(summary)).not.toContain('ghp_secret');
    expect(JSON.stringify(summary)).not.toContain('encrypted:ghp_secret');

    const [raw] = await t.db
      .select({
        encryptedToken: skillSyncCredentials.encryptedToken,
        tokenHash: skillSyncCredentials.tokenHash,
      })
      .from(skillSyncCredentials)
      .where(
        and(
          eq(skillSyncCredentials.provider, 'github'),
          eq(skillSyncCredentials.credentialKey, 'github-skills-prod'),
        ),
      );
    if (!raw) {
      throw new Error('Expected stored skill sync credential');
    }
    expect(raw.encryptedToken).toBe('encrypted:ghp_secret');
    expect(raw.tokenHash).toHaveLength(64);
  });

  it('replaces the stored token on a repeat upsert of the same credential key', async () => {
    await methods.upsertSkillSyncCredential({
      provider: 'github',
      credentialKey: 'github-skills-prod',
      token: 'ghp_first',
    });
    const summary = await methods.upsertSkillSyncCredential({
      provider: 'github',
      credentialKey: 'github-skills-prod',
      token: 'ghp_second',
    });
    expect(summary.credentialPresent).toBe(true);

    const rows = await methods.listSkillSyncCredentials('github');
    expect(rows).toHaveLength(1);

    const token = await methods.getSkillSyncCredentialToken('github', 'github-skills-prod');
    expect(token).toBe('ghp_second');
  });

  it('decrypts GitHub tokens only through the token accessor', async () => {
    await methods.upsertSkillSyncCredential({
      provider: 'github',
      credentialKey: 'github-skills-prod',
      token: 'github_pat_secret',
    });
    const token = await methods.getSkillSyncCredentialToken('github', 'github-skills-prod');
    expect(decryptV2).toHaveBeenCalledWith('encrypted:github_pat_secret');
    expect(token).toBe('github_pat_secret');
  });

  it('uses the status table as a Postgres-backed sync lock', async () => {
    await expect(
      methods.tryAcquireSkillSyncLock({
        provider: 'github',
        lockOwner: 'worker-a',
        leaseMs: 60_000,
      }),
    ).resolves.toBe(true);
    await expect(
      methods.tryAcquireSkillSyncLock({
        provider: 'github',
        lockOwner: 'worker-a',
        leaseMs: 60_000,
      }),
    ).resolves.toBe(false);
    await expect(
      methods.tryAcquireSkillSyncLock({
        provider: 'github',
        lockOwner: 'worker-b',
        leaseMs: 60_000,
      }),
    ).resolves.toBe(false);
    await expect(
      methods.refreshSkillSyncLock({
        provider: 'github',
        lockOwner: 'worker-a',
        leaseMs: 60_000,
      }),
    ).resolves.toBe(true);
    await methods.releaseSkillSyncLock({ provider: 'github', lockOwner: 'worker-a' });
    await expect(
      methods.tryAcquireSkillSyncLock({
        provider: 'github',
        lockOwner: 'worker-b',
        leaseMs: 60_000,
      }),
    ).resolves.toBe(true);
  });

  it('does not list the internal lock row among source statuses', async () => {
    await methods.tryAcquireSkillSyncLock({
      provider: 'github',
      lockOwner: 'worker-a',
      leaseMs: 60_000,
    });
    await methods.upsertSkillSyncStatus({
      provider: 'github',
      sourceId: 'librechat-skills',
      status: 'succeeded',
      syncedSkillCount: 1,
    });
    const statuses = await methods.listSkillSyncStatuses('github');
    expect(statuses).toHaveLength(1);
    expect(statuses[0].sourceId).toBe('librechat-skills');
  });

  it('clears stale source errors after a successful sync status update', async () => {
    await methods.upsertSkillSyncStatus({
      provider: 'github',
      sourceId: 'librechat-skills',
      status: 'failed',
      errorCode: 'SKILL_PARSE_FAILED',
      errorMessage: 'bad frontmatter',
    });

    const success = await methods.upsertSkillSyncStatus({
      provider: 'github',
      sourceId: 'librechat-skills',
      status: 'succeeded',
      syncedSkillCount: 1,
      syncedFileCount: 2,
    });

    expect(success.status).toBe('succeeded');
    expect(success.errorCode).toBeUndefined();
    expect(success.errorMessage).toBeUndefined();
    expect(success.syncedSkillCount).toBe(1);
    expect(success.syncedFileCount).toBe(2);
    expect(success.lastSuccessAt).toBeInstanceOf(Date);
  });

  it('keeps status rows separate for the same source id in different tenants', () =>
    asSystem(async () => {
      await methods.upsertSkillSyncStatus({
        provider: 'github',
        sourceId: 'shared-source',
        tenantId: 'tenant-a',
        status: 'succeeded',
        syncedSkillCount: 1,
      });
      await methods.upsertSkillSyncStatus({
        provider: 'github',
        sourceId: 'shared-source',
        tenantId: 'tenant-b',
        status: 'failed',
        errorCode: 'TENANT_B_FAILURE',
      });

      const tenantA = await methods.getSkillSyncStatus('github', 'shared-source', 'tenant-a');
      const tenantB = await methods.getSkillSyncStatus('github', 'shared-source', 'tenant-b');

      expect(tenantA).toMatchObject({
        sourceId: 'shared-source',
        tenantId: 'tenant-a',
        status: 'succeeded',
        syncedSkillCount: 1,
      });
      expect(tenantB).toMatchObject({
        sourceId: 'shared-source',
        tenantId: 'tenant-b',
        status: 'failed',
        errorCode: 'TENANT_B_FAILURE',
      });
    }));

  it('keeps sync locks separate per tenant', () =>
    asSystem(async () => {
      await expect(
        methods.tryAcquireSkillSyncLock({
          provider: 'github',
          tenantId: 'tenant-a',
          lockOwner: 'worker-a',
          leaseMs: 60_000,
        }),
      ).resolves.toBe(true);
      await expect(
        methods.tryAcquireSkillSyncLock({
          provider: 'github',
          tenantId: 'tenant-b',
          lockOwner: 'worker-b',
          leaseMs: 60_000,
        }),
      ).resolves.toBe(true);
      await expect(
        methods.tryAcquireSkillSyncLock({
          provider: 'github',
          tenantId: 'tenant-a',
          lockOwner: 'worker-c',
          leaseMs: 60_000,
        }),
      ).resolves.toBe(false);
    }));
});
