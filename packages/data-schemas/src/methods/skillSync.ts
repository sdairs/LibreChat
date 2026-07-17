import { createHash } from 'crypto';
import { and, asc, eq, gt, ne, or, sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Types } from 'mongoose';
import type { ISkillSyncStatus, SkillSyncProvider, SkillSyncRunStatus } from '~/types/skillSync';

import { skillSyncCredentials, skillSyncStatuses } from '~/db/schema';
import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { encryptV2, decryptV2 } from '~/crypto';

const LOCK_SOURCE_ID = '__global_lock__';

export type SkillSyncCredentialSummary = {
  provider: SkillSyncProvider;
  credentialKey: string;
  credentialPresent: boolean;
  tokenFingerprint?: string;
  createdAt?: Date;
  updatedAt?: Date;
};

export type UpsertSkillSyncCredentialInput = {
  provider: SkillSyncProvider;
  credentialKey: string;
  token: string;
  userId?: Types.ObjectId;
};

export type SkillSyncStatusInput = {
  provider: SkillSyncProvider;
  sourceId: string;
  tenantId?: string;
  status: SkillSyncRunStatus;
  credentialKey?: string;
  owner?: string;
  repo?: string;
  ref?: string;
  paths?: string[];
  startedAt?: Date;
  finishedAt?: Date;
  errorCode?: string;
  errorMessage?: string;
  syncedSkillCount?: number;
  syncedFileCount?: number;
  deletedSkillCount?: number;
  deletedFileCount?: number;
};

export type SkillSyncLockInput = {
  provider: SkillSyncProvider;
  lockOwner: string;
  leaseMs: number;
  tenantId?: string;
};

export type SkillSyncReleaseLockInput = {
  provider: SkillSyncProvider;
  lockOwner: string;
  tenantId?: string;
};

export type SkillSyncMethods = {
  upsertSkillSyncCredential: (
    input: UpsertSkillSyncCredentialInput,
  ) => Promise<SkillSyncCredentialSummary>;
  deleteSkillSyncCredential: (
    provider: SkillSyncProvider,
    credentialKey: string,
  ) => Promise<{ deleted: boolean }>;
  listSkillSyncCredentials: (provider: SkillSyncProvider) => Promise<SkillSyncCredentialSummary[]>;
  getSkillSyncCredentialToken: (
    provider: SkillSyncProvider,
    credentialKey: string,
  ) => Promise<string | null>;
  getSkillSyncCredentialSummary: (
    provider: SkillSyncProvider,
    credentialKey: string,
  ) => Promise<SkillSyncCredentialSummary | null>;
  listSkillSyncStatuses: (provider: SkillSyncProvider) => Promise<ISkillSyncStatus[]>;
  getSkillSyncStatus: (
    provider: SkillSyncProvider,
    sourceId: string,
    tenantId?: string,
  ) => Promise<ISkillSyncStatus | null>;
  upsertSkillSyncStatus: (input: SkillSyncStatusInput) => Promise<ISkillSyncStatus>;
  tryAcquireSkillSyncLock: (params: SkillSyncLockInput) => Promise<boolean>;
  refreshSkillSyncLock: (params: SkillSyncLockInput) => Promise<boolean>;
  releaseSkillSyncLock: (params: SkillSyncReleaseLockInput) => Promise<void>;
};

type CredentialRow = typeof skillSyncCredentials.$inferSelect;
type StatusRow = typeof skillSyncStatuses.$inferSelect;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape here and
 * presented as the P0 client-contract type (a plain object with string ids at runtime).
 */
function toLean<T>(value: object): T {
  return value as T;
}

/** Maps a `skill_sync_statuses` row to the lean {@link ISkillSyncStatus} read contract. */
function toStatusDoc(row: StatusRow): ISkillSyncStatus {
  return toLean<ISkillSyncStatus>(
    stripNulls({
      _id: row.id,
      provider: row.provider,
      sourceId: row.sourceId,
      tenantId: row.tenantId,
      status: row.status,
      credentialKey: row.credentialKey,
      owner: row.owner,
      repo: row.repo,
      ref: row.ref,
      paths: row.paths,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      lastSuccessAt: row.lastSuccessAt,
      lastFailureAt: row.lastFailureAt,
      errorCode: row.errorCode,
      errorMessage: row.errorMessage,
      syncedSkillCount: row.syncedSkillCount,
      syncedFileCount: row.syncedFileCount,
      deletedSkillCount: row.deletedSkillCount,
      deletedFileCount: row.deletedFileCount,
      lockOwner: row.lockOwner,
      lockExpiresAt: row.lockExpiresAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

function summarizeCredential(
  credential: Pick<
    CredentialRow,
    'provider' | 'credentialKey' | 'tokenHash' | 'createdAt' | 'updatedAt'
  >,
): SkillSyncCredentialSummary {
  return {
    provider: credential.provider as SkillSyncProvider,
    credentialKey: credential.credentialKey,
    credentialPresent: true,
    tokenFingerprint: credential.tokenHash.slice(0, 12),
    createdAt: credential.createdAt,
    updatedAt: credential.updatedAt,
  };
}

export function createSkillSyncMethods(_mongoose: typeof import('mongoose')): SkillSyncMethods {
  /** Read-scope predicate: an explicit tenant matches its own rows; absent tenant matches `''`. */
  function statusTenant(tenantId?: string): SQL {
    return eq(skillSyncStatuses.tenantId, tenantId ?? '');
  }

  async function upsertSkillSyncCredential(
    input: UpsertSkillSyncCredentialInput,
  ): Promise<SkillSyncCredentialSummary> {
    const encryptedToken = await encryptV2(input.token);
    const tokenHash = hashToken(input.token);
    const [row] = await getDb()
      .insert(skillSyncCredentials)
      .values({
        id: newId(),
        provider: input.provider,
        credentialKey: input.credentialKey,
        encryptedToken,
        tokenHash,
        createdBy: input.userId ? String(input.userId) : null,
        updatedBy: input.userId ? String(input.userId) : null,
        tenantId: getInsertTenantId(),
      })
      .onConflictDoUpdate({
        target: [skillSyncCredentials.provider, skillSyncCredentials.credentialKey],
        set: {
          encryptedToken,
          tokenHash,
          updatedBy: input.userId ? String(input.userId) : null,
        },
      })
      .returning({
        provider: skillSyncCredentials.provider,
        credentialKey: skillSyncCredentials.credentialKey,
        tokenHash: skillSyncCredentials.tokenHash,
        createdAt: skillSyncCredentials.createdAt,
        updatedAt: skillSyncCredentials.updatedAt,
      });
    return summarizeCredential(row);
  }

  async function deleteSkillSyncCredential(
    provider: SkillSyncProvider,
    credentialKey: string,
  ): Promise<{ deleted: boolean }> {
    const result = await getDb()
      .delete(skillSyncCredentials)
      .where(
        and(
          eq(skillSyncCredentials.provider, provider),
          eq(skillSyncCredentials.credentialKey, credentialKey),
        ),
      );
    return { deleted: (result.rowCount ?? 0) > 0 };
  }

  async function listSkillSyncCredentials(
    provider: SkillSyncProvider,
  ): Promise<SkillSyncCredentialSummary[]> {
    const rows = await getDb()
      .select({
        provider: skillSyncCredentials.provider,
        credentialKey: skillSyncCredentials.credentialKey,
        tokenHash: skillSyncCredentials.tokenHash,
        createdAt: skillSyncCredentials.createdAt,
        updatedAt: skillSyncCredentials.updatedAt,
      })
      .from(skillSyncCredentials)
      .where(eq(skillSyncCredentials.provider, provider))
      .orderBy(asc(skillSyncCredentials.credentialKey));
    return rows.map(summarizeCredential);
  }

  async function getSkillSyncCredentialToken(
    provider: SkillSyncProvider,
    credentialKey: string,
  ): Promise<string | null> {
    const [row] = await getDb()
      .select({ encryptedToken: skillSyncCredentials.encryptedToken })
      .from(skillSyncCredentials)
      .where(
        and(
          eq(skillSyncCredentials.provider, provider),
          eq(skillSyncCredentials.credentialKey, credentialKey),
        ),
      )
      .limit(1);
    if (!row) {
      return null;
    }
    return decryptV2(row.encryptedToken);
  }

  async function getSkillSyncCredentialSummary(
    provider: SkillSyncProvider,
    credentialKey: string,
  ): Promise<SkillSyncCredentialSummary | null> {
    const [row] = await getDb()
      .select({
        provider: skillSyncCredentials.provider,
        credentialKey: skillSyncCredentials.credentialKey,
        tokenHash: skillSyncCredentials.tokenHash,
        createdAt: skillSyncCredentials.createdAt,
        updatedAt: skillSyncCredentials.updatedAt,
      })
      .from(skillSyncCredentials)
      .where(
        and(
          eq(skillSyncCredentials.provider, provider),
          eq(skillSyncCredentials.credentialKey, credentialKey),
        ),
      )
      .limit(1);
    if (!row) {
      return null;
    }
    return summarizeCredential(row);
  }

  async function listSkillSyncStatuses(provider: SkillSyncProvider): Promise<ISkillSyncStatus[]> {
    const rows = await getDb()
      .select()
      .from(skillSyncStatuses)
      .where(
        and(
          eq(skillSyncStatuses.provider, provider),
          ne(skillSyncStatuses.sourceId, LOCK_SOURCE_ID),
        ),
      )
      .orderBy(asc(skillSyncStatuses.sourceId));
    return rows.map(toStatusDoc);
  }

  async function getSkillSyncStatus(
    provider: SkillSyncProvider,
    sourceId: string,
    tenantId?: string,
  ): Promise<ISkillSyncStatus | null> {
    const [row] = await getDb()
      .select()
      .from(skillSyncStatuses)
      .where(
        and(
          eq(skillSyncStatuses.provider, provider),
          eq(skillSyncStatuses.sourceId, sourceId),
          statusTenant(tenantId),
        ),
      )
      .limit(1);
    return row ? toStatusDoc(row) : null;
  }

  async function upsertSkillSyncStatus(input: SkillSyncStatusInput): Promise<ISkillSyncStatus> {
    const now = new Date();
    const success = input.status === 'succeeded';
    const failure = input.status === 'failed';
    const tenantId = input.tenantId ?? getInsertTenantId();

    const set: PgUpdateSetSource<typeof skillSyncStatuses> = {
      status: input.status,
      credentialKey: input.credentialKey ?? null,
      owner: input.owner ?? null,
      repo: input.repo ?? null,
      ref: input.ref ?? null,
      paths: input.paths ?? null,
      startedAt: input.startedAt ?? null,
      finishedAt: input.finishedAt ?? null,
      syncedSkillCount: input.syncedSkillCount ?? 0,
      syncedFileCount: input.syncedFileCount ?? 0,
      deletedSkillCount: input.deletedSkillCount ?? 0,
      deletedFileCount: input.deletedFileCount ?? 0,
      /* Success/failure stamp their respective timestamps; a non-failure run clears stale errors. */
      errorCode: failure ? (input.errorCode ?? null) : null,
      errorMessage: failure ? (input.errorMessage ?? null) : null,
    };
    if (success) {
      set.lastSuccessAt = input.finishedAt ?? now;
    }
    if (failure) {
      set.lastFailureAt = input.finishedAt ?? now;
    }

    const [row] = await getDb()
      .insert(skillSyncStatuses)
      .values({
        id: newId(),
        provider: input.provider,
        sourceId: input.sourceId,
        status: input.status,
        credentialKey: input.credentialKey,
        owner: input.owner,
        repo: input.repo,
        ref: input.ref,
        paths: input.paths,
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
        lastSuccessAt: success ? (input.finishedAt ?? now) : undefined,
        lastFailureAt: failure ? (input.finishedAt ?? now) : undefined,
        errorCode: failure ? input.errorCode : undefined,
        errorMessage: failure ? input.errorMessage : undefined,
        syncedSkillCount: input.syncedSkillCount ?? 0,
        syncedFileCount: input.syncedFileCount ?? 0,
        deletedSkillCount: input.deletedSkillCount ?? 0,
        deletedFileCount: input.deletedFileCount ?? 0,
        tenantId,
      })
      .onConflictDoUpdate({
        target: [
          skillSyncStatuses.provider,
          skillSyncStatuses.sourceId,
          skillSyncStatuses.tenantId,
        ],
        set,
      })
      .returning();
    return toStatusDoc(row);
  }

  async function tryAcquireSkillSyncLock(params: SkillSyncLockInput): Promise<boolean> {
    const now = new Date();
    const lockExpiresAt = new Date(now.getTime() + params.leaseMs);
    const tenantId = params.tenantId ?? getInsertTenantId();
    /**
     * Atomic acquire: insert the lock row if absent, or steal it on conflict only when the current
     * lease is unheld/expired (`WHERE` guard on the DO UPDATE). `RETURNING lock_owner` reflects the
     * post-write owner — a caller that lost the race gets a row unchanged by them, so the
     * `lockOwner === params.lockOwner` check reports acquisition truthfully. Race-safe without a
     * dup-key catch (single atomic statement).
     */
    const [row] = await getDb()
      .insert(skillSyncStatuses)
      .values({
        id: newId(),
        provider: params.provider,
        sourceId: LOCK_SOURCE_ID,
        status: 'running',
        lockOwner: params.lockOwner,
        lockExpiresAt,
        startedAt: now,
        tenantId,
      })
      .onConflictDoUpdate({
        target: [
          skillSyncStatuses.provider,
          skillSyncStatuses.sourceId,
          skillSyncStatuses.tenantId,
        ],
        set: {
          status: 'running',
          lockOwner: params.lockOwner,
          lockExpiresAt,
          startedAt: now,
        },
        setWhere: or(
          sql`${skillSyncStatuses.lockExpiresAt} IS NULL`,
          sql`${skillSyncStatuses.lockExpiresAt} <= ${now}`,
        ),
      })
      .returning({ lockOwner: skillSyncStatuses.lockOwner });
    return row?.lockOwner === params.lockOwner;
  }

  async function refreshSkillSyncLock(params: SkillSyncLockInput): Promise<boolean> {
    const now = new Date();
    const rows = await getDb()
      .update(skillSyncStatuses)
      .set({
        status: 'running',
        lockExpiresAt: new Date(now.getTime() + params.leaseMs),
      })
      .where(
        and(
          eq(skillSyncStatuses.provider, params.provider),
          eq(skillSyncStatuses.sourceId, LOCK_SOURCE_ID),
          statusTenant(params.tenantId),
          eq(skillSyncStatuses.lockOwner, params.lockOwner),
          gt(skillSyncStatuses.lockExpiresAt, now),
        ),
      )
      .returning({ id: skillSyncStatuses.id });
    return rows.length > 0;
  }

  async function releaseSkillSyncLock(params: SkillSyncReleaseLockInput): Promise<void> {
    await getDb()
      .update(skillSyncStatuses)
      .set({
        status: 'idle',
        finishedAt: new Date(),
        lockOwner: null,
        lockExpiresAt: null,
      })
      .where(
        and(
          eq(skillSyncStatuses.provider, params.provider),
          eq(skillSyncStatuses.sourceId, LOCK_SOURCE_ID),
          statusTenant(params.tenantId),
          eq(skillSyncStatuses.lockOwner, params.lockOwner),
        ),
      );
  }

  return {
    upsertSkillSyncCredential,
    deleteSkillSyncCredential,
    listSkillSyncCredentials,
    getSkillSyncCredentialToken,
    getSkillSyncCredentialSummary,
    listSkillSyncStatuses,
    getSkillSyncStatus,
    upsertSkillSyncStatus,
    tryAcquireSkillSyncLock,
    refreshSkillSyncLock,
    releaseSkillSyncLock,
  };
}
