import { sql } from 'drizzle-orm';

import type { PgTable } from 'drizzle-orm/pg-core';
import type { TestDb } from '../testing/db';

import { createTestDb, seedUser, truncateAllTables } from '../testing';
import { tenantStorage } from '../config/tenantContext';
import { getInsertTenantId } from './tenant';
import { deleteExpired } from './sweeper';
import { getDb, setDbForTests } from './client';
import { newId } from './ids';
import {
  aclEntries,
  agentApiKeys,
  conversations,
  expressSessions,
  files,
  keys,
  kv,
  messages,
  sessions,
  sharedLinks,
  tokens,
  toolCalls,
  users,
} from './schema';

jest.mock('../config/winston', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const TENANT = 'tenant-sweeper-spec';
const run = <T>(fn: () => Promise<T>): Promise<T> => tenantStorage.run({ tenantId: TENANT }, fn);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

function tenanted<T extends object>(values: T): T & { tenantId: string } {
  return { ...values, tenantId: getInsertTenantId() };
}

async function countRows(table: PgTable): Promise<number> {
  const [row] = await getDb()
    .select({ n: sql<number>`count(*)::int` })
    .from(table);
  return row?.n ?? 0;
}

const expired = new Date(Date.now() - HOUR);
const surviving = new Date(Date.now() + HOUR);

interface ExpiryCase {
  name: string;
  table: PgTable;
  /** Seeds one expired row and one surviving row; needs no FK owner unless `ownsUser`. */
  arrange: (ownerId: string) => Promise<void>;
  /** Rows expected to remain in `table` after the sweep. */
  survivors: number;
}

const cases: ExpiryCase[] = [
  {
    name: 'acl_entries.expired_at',
    table: aclEntries,
    survivors: 1,
    arrange: async () => {
      const base = { principalType: 'user', resourceType: 'agent', permBits: 1 } as const;
      await getDb()
        .insert(aclEntries)
        .values(tenanted({ ...base, resourceId: newId(), expiredAt: expired }));
      await getDb()
        .insert(aclEntries)
        .values(tenanted({ ...base, resourceId: newId(), expiredAt: surviving }));
    },
  },
  {
    name: 'agent_api_keys.expires_at',
    table: agentApiKeys,
    survivors: 1,
    arrange: async (ownerId) => {
      const base = { userId: ownerId, keyHash: 'h', keyPrefix: 'p' } as const;
      await getDb()
        .insert(agentApiKeys)
        .values(tenanted({ ...base, name: 'expired', expiresAt: expired }));
      await getDb()
        .insert(agentApiKeys)
        .values(tenanted({ ...base, name: 'survivor', expiresAt: surviving }));
    },
  },
  {
    name: 'conversations.expired_at',
    table: conversations,
    survivors: 1,
    arrange: async (ownerId) => {
      await getDb()
        .insert(conversations)
        .values(tenanted({ conversationId: newId(), userId: ownerId, expiredAt: expired }));
      await getDb()
        .insert(conversations)
        .values(tenanted({ conversationId: newId(), userId: ownerId, expiredAt: surviving }));
    },
  },
  {
    name: 'keys.expires_at',
    table: keys,
    survivors: 1,
    arrange: async (ownerId) => {
      await getDb()
        .insert(keys)
        .values(tenanted({ userId: ownerId, name: 'expired', value: 'v', expiresAt: expired }));
      await getDb()
        .insert(keys)
        .values(tenanted({ userId: ownerId, name: 'survivor', value: 'v', expiresAt: surviving }));
    },
  },
  {
    name: 'messages.expired_at',
    table: messages,
    survivors: 1,
    arrange: async (ownerId) => {
      const base = { conversationId: newId(), userId: ownerId } as const;
      await getDb()
        .insert(messages)
        .values(tenanted({ ...base, messageId: newId(), expiredAt: expired }));
      await getDb()
        .insert(messages)
        .values(tenanted({ ...base, messageId: newId(), expiredAt: surviving }));
    },
  },
  {
    name: 'sessions.expiration',
    table: sessions,
    survivors: 1,
    arrange: async (ownerId) => {
      await getDb()
        .insert(sessions)
        .values(tenanted({ userId: ownerId, refreshTokenHash: 'expired', expiration: expired }));
      await getDb()
        .insert(sessions)
        .values(tenanted({ userId: ownerId, refreshTokenHash: 'survivor', expiration: surviving }));
    },
  },
  {
    name: 'shared_links.expired_at',
    table: sharedLinks,
    survivors: 1,
    arrange: async (ownerId) => {
      await getDb()
        .insert(sharedLinks)
        .values(tenanted({ conversationId: newId(), userId: ownerId, expiredAt: expired }));
      await getDb()
        .insert(sharedLinks)
        .values(tenanted({ conversationId: newId(), userId: ownerId, expiredAt: surviving }));
    },
  },
  {
    name: 'tokens.expires_at',
    table: tokens,
    survivors: 1,
    arrange: async (ownerId) => {
      await getDb()
        .insert(tokens)
        .values(tenanted({ userId: ownerId, token: 'expired', expiresAt: expired }));
      await getDb()
        .insert(tokens)
        .values(tenanted({ userId: ownerId, token: 'survivor', expiresAt: surviving }));
    },
  },
  {
    name: 'tool_calls.expired_at',
    table: toolCalls,
    survivors: 1,
    arrange: async (ownerId) => {
      const base = {
        conversationId: newId(),
        messageId: newId(),
        userId: ownerId,
      } as const;
      await getDb()
        .insert(toolCalls)
        .values(tenanted({ ...base, toolId: 'expired', expiredAt: expired }));
      await getDb()
        .insert(toolCalls)
        .values(tenanted({ ...base, toolId: 'survivor', expiredAt: surviving }));
    },
  },
  {
    name: 'express_sessions.expire',
    table: expressSessions,
    survivors: 1,
    arrange: async () => {
      await getDb()
        .insert(expressSessions)
        .values(tenanted({ sid: 'expired', sess: {}, expire: expired }));
      await getDb()
        .insert(expressSessions)
        .values(tenanted({ sid: 'survivor', sess: {}, expire: surviving }));
    },
  },
  {
    name: 'kv.expires_at',
    table: kv,
    // survivor + eternal (a row with no expiry must never be swept)
    survivors: 2,
    arrange: async () => {
      await getDb()
        .insert(kv)
        .values(tenanted({ namespace: 'ns', key: 'expired', value: {}, expiresAt: expired }));
      await getDb()
        .insert(kv)
        .values(tenanted({ namespace: 'ns', key: 'survivor', value: {}, expiresAt: surviving }));
      await getDb()
        .insert(kv)
        .values(tenanted({ namespace: 'ns', key: 'eternal', value: {} }));
    },
  },
];

describe('deleteExpired — per-table expiry', () => {
  test.each(cases)('$name: deletes expired rows, keeps the rest', async (c) => {
    await run(async () => {
      const ownerId = await seedUser(getDb());
      await c.arrange(ownerId);
      await deleteExpired();
      expect(await countRows(c.table)).toBe(c.survivors);
    });
  });
});

describe('deleteExpired — offset semantics (Mongo expireAfterSeconds parity)', () => {
  test('users.expires_at: +7d grace — only rows expired more than 7 days ago are swept', async () => {
    await run(async () => {
      await getDb()
        .insert(users)
        .values(tenanted({ email: 'gone@test.local', expiresAt: new Date(Date.now() - 8 * DAY) }));
      await getDb()
        .insert(users)
        .values(tenanted({ email: 'grace@test.local', expiresAt: new Date(Date.now() - 1 * DAY) }));
      await getDb()
        .insert(users)
        .values(tenanted({ email: 'noexpiry@test.local' }));

      await deleteExpired();

      const remaining = await getDb().select({ email: users.email }).from(users);
      const emails = remaining.map((r) => r.email).sort();
      expect(emails).toEqual(['grace@test.local', 'noexpiry@test.local']);
    });
  });

  test('files.expires_at: +1h grace — only uploads expired more than 1 hour ago are swept', async () => {
    await run(async () => {
      const ownerId = await seedUser(getDb());
      const base = {
        userId: ownerId,
        bytes: 1,
        filename: 'f',
        filepath: '/f',
        type: 'text/plain',
      } as const;
      await getDb()
        .insert(files)
        .values(tenanted({ ...base, fileId: newId(), expiresAt: new Date(Date.now() - 2 * HOUR) }));
      await getDb()
        .insert(files)
        .values(
          tenanted({
            ...base,
            fileId: newId(),
            expiresAt: new Date(Date.now() - 30 * 60 * 1000),
          }),
        );

      await deleteExpired();

      expect(await countRows(files)).toBe(1);
    });
  });

  test('files.expired_at (retention) is NOT swept by P4 — storage cleanup runs first (app-side)', async () => {
    await run(async () => {
      const ownerId = await seedUser(getDb());
      await getDb()
        .insert(files)
        .values(
          tenanted({
            userId: ownerId,
            fileId: newId(),
            bytes: 1,
            filename: 'f',
            filepath: '/f',
            type: 'text/plain',
            expiredAt: new Date(Date.now() - 10 * DAY),
          }),
        );

      await deleteExpired();

      expect(await countRows(files)).toBe(1);
    });
  });
});

describe('deleteExpired — batch drain', () => {
  test('loops until a table with more expired rows than the batch size is fully drained', async () => {
    await run(async () => {
      const ownerId = await seedUser(getDb());
      const rows = Array.from({ length: 25 }, () =>
        tenanted({ userId: ownerId, refreshTokenHash: newId(), expiration: expired }),
      );
      await getDb().insert(sessions).values(rows);
      // One survivor to prove the loop stops at the right boundary.
      await getDb()
        .insert(sessions)
        .values(tenanted({ userId: ownerId, refreshTokenHash: 'keep', expiration: surviving }));

      const summary = await deleteExpired({ batchSize: 10 });

      expect(summary.deleted.sessions).toBe(25);
      expect(await countRows(sessions)).toBe(1);
    });
  });
});

describe('deleteExpired — onSearchExpired retention hook', () => {
  test('emits conversation/message ids on retention sweep; no hook for other tables', async () => {
    await run(async () => {
      const ownerId = await seedUser(getDb());
      const convoIds = [newId(), newId()];
      const messageIds = [newId(), newId(), newId()];

      for (const conversationId of convoIds) {
        await getDb()
          .insert(conversations)
          .values(tenanted({ conversationId, userId: ownerId, expiredAt: expired }));
      }
      for (const messageId of messageIds) {
        await getDb()
          .insert(messages)
          .values(
            tenanted({ messageId, conversationId: newId(), userId: ownerId, expiredAt: expired }),
          );
      }
      // An expired non-retention table must not trigger the hook.
      await getDb()
        .insert(keys)
        .values(tenanted({ userId: ownerId, name: 'k', value: 'v', expiresAt: expired }));

      const calls: Array<{ kind: string; ids: string[] }> = [];
      await deleteExpired({
        batchSize: 1000,
        onSearchExpired: (kind, ids) => {
          calls.push({ kind, ids });
        },
      });

      const convoCall = calls.find((c) => c.kind === 'conversation');
      const messageCall = calls.find((c) => c.kind === 'message');
      expect(convoCall?.ids.slice().sort()).toEqual(convoIds.slice().sort());
      expect(messageCall?.ids.slice().sort()).toEqual(messageIds.slice().sort());
      expect(calls.every((c) => c.kind === 'conversation' || c.kind === 'message')).toBe(true);
    });
  });

  test('is a NO-OP by default — expired conversations sweep without a hook and without throwing', async () => {
    await run(async () => {
      const ownerId = await seedUser(getDb());
      await getDb()
        .insert(conversations)
        .values(tenanted({ conversationId: newId(), userId: ownerId, expiredAt: expired }));

      await expect(deleteExpired()).resolves.toEqual(
        expect.objectContaining({ deleted: expect.objectContaining({ conversations: 1 }) }),
      );
      expect(await countRows(conversations)).toBe(0);
    });
  });
});

describe('deleteExpired — cross-tenant system sweep', () => {
  test('sweeps expired rows across every tenant (runs under the system context)', async () => {
    const tenantA = 'tenant-a';
    const tenantB = 'tenant-b';

    const seedExpired = (tenant: string): Promise<void> =>
      tenantStorage.run({ tenantId: tenant }, async () => {
        const ownerId = await seedUser(getDb());
        await getDb()
          .insert(sessions)
          .values({
            userId: ownerId,
            refreshTokenHash: `expired-${tenant}`,
            expiration: expired,
            tenantId: tenant,
          });
      });

    await seedExpired(tenantA);
    await seedExpired(tenantB);

    const summary = await deleteExpired();
    expect(summary.deleted.sessions).toBe(2);

    for (const tenant of [tenantA, tenantB]) {
      await tenantStorage.run({ tenantId: tenant }, async () => {
        expect(await countRows(sessions)).toBe(0);
      });
    }
  });
});

describe('deleteExpired — summary', () => {
  test('returns per-table counts and a grand total; untouched tables report zero', async () => {
    await run(async () => {
      const ownerId = await seedUser(getDb());
      await getDb()
        .insert(keys)
        .values(tenanted({ userId: ownerId, name: 'k', value: 'v', expiresAt: expired }));

      const summary = await deleteExpired();
      expect(summary.deleted.keys).toBe(1);
      expect(summary.deleted.tokens).toBe(0);
      expect(summary.total).toBe(1);
    });
  });
});
