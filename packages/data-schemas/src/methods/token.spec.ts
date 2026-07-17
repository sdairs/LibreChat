import mongoose from 'mongoose';
import { and, eq } from 'drizzle-orm';

import type { TestDb } from '../testing/db';

import { createTestDb, seedUser, truncateAllTables } from '../testing';
import { getDb, getInsertTenantId, setDbForTests } from '~/db';
import { tenantStorage } from '~/config/tenantContext';
import { createTokenMethods } from './token';
import { tokens } from '~/db/schema';

/** Mocking logger */
jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const TENANT = 'tenant-token-spec';
const run = <T>(fn: () => Promise<T>): Promise<T> => tenantStorage.run({ tenantId: TENANT }, fn);

let t: TestDb;
const methods = createTokenMethods(mongoose);

interface TokenSeed {
  token: string;
  userId: string;
  email?: string;
  identifier?: string;
  type?: string;
  createdAt?: Date;
  expiresAt: Date;
}

async function insertTokens(rows: TokenSeed[]): Promise<void> {
  await getDb()
    .insert(tokens)
    .values(rows.map((row) => ({ ...row, tenantId: getInsertTenantId() })));
}

const listTokens = () => getDb().select().from(tokens);
const newUser = () => seedUser(getDb());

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

describe('Token Methods - Detailed Tests', () => {
  describe('createToken', () => {
    test('should create a token with correct expiry time', async () => {
      await run(async () => {
        const userId = await newUser();
        const tokenData = {
          token: 'test-token-123',
          userId,
          email: 'test@example.com',
          expiresIn: 3600, // 1 hour
        };

        const token = await methods.createToken(tokenData);

        expect(token).toBeDefined();
        expect(token.token).toBe(tokenData.token);
        expect(token.userId.toString()).toBe(userId.toString());
        expect(token.email).toBe(tokenData.email);

        // Check expiry time
        const expectedExpiry = new Date(token.createdAt.getTime() + tokenData.expiresIn * 1000);
        expect(token.expiresAt.getTime()).toBe(expectedExpiry.getTime());
      });
    });

    test('should create token with all required fields', async () => {
      await run(async () => {
        const userId = await newUser();
        const tokenData = {
          token: 'minimal-token',
          userId,
          expiresIn: 1800,
        };

        const token = await methods.createToken(tokenData);

        expect(token).toBeDefined();
        expect(token.token).toBe(tokenData.token);
        expect(token.userId.toString()).toBe(userId.toString());
        expect(token.email).toBeUndefined();
      });
    });

    test('should create token with identifier field', async () => {
      await run(async () => {
        const userId = await newUser();
        const tokenData = {
          token: 'identifier-token',
          userId,
          identifier: 'oauth-identifier-123',
          expiresIn: 7200,
        };

        const token = await methods.createToken(tokenData);

        expect(token).toBeDefined();
        expect(token.identifier).toBe(tokenData.identifier);
      });
    });

    test('should create an invite token with no userId (user does not exist yet)', async () => {
      await run(async () => {
        const token = await methods.createToken({
          token: 'invite-token-hash',
          email: 'invitee@example.com',
          expiresIn: 604800,
        });

        expect(token).toBeDefined();
        expect(token.token).toBe('invite-token-hash');
        expect(token.email).toBe('invitee@example.com');

        const [row] = await listTokens().where(eq(tokens.token, 'invite-token-hash'));
        expect(row).toBeDefined();
        expect(row.userId).toBeNull();
      });
    });

    test('should treat an explicit null userId the same as absent', async () => {
      await run(async () => {
        await methods.createToken({
          token: 'null-user-token',
          userId: null,
          email: 'invitee2@example.com',
          expiresIn: 604800,
        });

        const [row] = await listTokens().where(eq(tokens.token, 'null-user-token'));
        expect(row.userId).toBeNull();
      });
    });
  });

  describe('invite token lifecycle', () => {
    test('should find and delete an invite token by token+email without a userId', async () => {
      await run(async () => {
        await methods.createToken({
          token: 'invite-hash',
          email: 'newhire@example.com',
          expiresIn: 604800,
        });

        const found = await methods.findToken({
          token: 'invite-hash',
          email: 'newhire@example.com',
        });
        expect(found).toBeDefined();
        expect(found?.token).toBe('invite-hash');

        const deleted = await methods.deleteTokens({ token: 'invite-hash' });
        expect(deleted.deletedCount).toBe(1);

        const remaining = await listTokens();
        expect(remaining).toHaveLength(0);
      });
    });
  });

  describe('findToken', () => {
    let user1Id: string;
    let user2Id: string;

    beforeEach(async () => {
      await run(async () => {
        user1Id = await newUser();
        user2Id = await newUser();

        await insertTokens([
          {
            token: 'token-1',
            userId: user1Id,
            email: 'user1@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'token-2',
            userId: user2Id,
            email: 'user2@example.com',
            identifier: 'oauth-123',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'token-3',
            userId: user1Id,
            email: 'user1-alt@example.com', // Different email for realistic scenario
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);
      });
    });

    test('should find token by token value', async () => {
      await run(async () => {
        const found = await methods.findToken({ token: 'token-1' });

        expect(found).toBeDefined();
        expect(found?.token).toBe('token-1');
        expect(found?.userId.toString()).toBe(user1Id.toString());
      });
    });

    test('should find token by userId', async () => {
      await run(async () => {
        const found = await methods.findToken({ userId: user2Id.toString() });

        expect(found).toBeDefined();
        expect(found?.token).toBe('token-2');
        expect(found?.email).toBe('user2@example.com');
      });
    });

    test('should find token by email', async () => {
      await run(async () => {
        const found = await methods.findToken({ email: 'user2@example.com' });

        expect(found).toBeDefined();
        expect(found?.token).toBe('token-2');
        expect(found?.userId.toString()).toBe(user2Id.toString());
      });
    });

    test('should find tokens with explicitly absent optional fields', async () => {
      await run(async () => {
        const legacyUserId = await newUser();
        await insertTokens([
          {
            token: 'legacy-reset-token',
            userId: legacyUserId,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'legacy-identified-token',
            userId: legacyUserId,
            identifier: 'oauth-legacy',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);

        const found = await methods.findToken({
          userId: legacyUserId.toString(),
          email: null,
          identifier: null,
          type: null,
        });

        expect(found).toBeDefined();
        expect(found?.token).toBe('legacy-reset-token');
      });
    });

    test('should find token by identifier', async () => {
      await run(async () => {
        const found = await methods.findToken({ identifier: 'oauth-123' });

        expect(found).toBeDefined();
        expect(found?.token).toBe('token-2');
        expect(found?.identifier).toBe('oauth-123');
      });
    });

    test('should find token by multiple criteria (AND condition)', async () => {
      await run(async () => {
        const found = await methods.findToken({
          userId: user1Id.toString(),
          email: 'user1@example.com',
        });

        expect(found).toBeDefined();
        expect(found?.token).toBe('token-1'); // Should find the only token matching both criteria
      });
    });

    test('should return null for non-existent token', async () => {
      await run(async () => {
        const found = await methods.findToken({ token: 'non-existent' });

        expect(found).toBeNull();
      });
    });

    test('should return null when criteria do not match together', async () => {
      await run(async () => {
        const found = await methods.findToken({
          userId: user1Id.toString(),
          email: 'user2@example.com', // Mismatched email
        });

        expect(found).toBeNull();
      });
    });

    test('should find most recent token with sort option', async () => {
      await run(async () => {
        const recentUserId = await newUser();

        // Create tokens with different timestamps
        const oldDate = new Date(Date.now() - 7200000); // 2 hours ago
        const midDate = new Date(Date.now() - 3600000); // 1 hour ago
        const newDate = new Date(); // now

        await insertTokens([
          {
            token: 'old-token',
            userId: recentUserId,
            email: 'recent@example.com',
            createdAt: oldDate,
            expiresAt: new Date(oldDate.getTime() + 86400000),
          },
          {
            token: 'mid-token',
            userId: recentUserId,
            email: 'recent@example.com',
            createdAt: midDate,
            expiresAt: new Date(midDate.getTime() + 86400000),
          },
          {
            token: 'new-token',
            userId: recentUserId,
            email: 'recent@example.com',
            createdAt: newDate,
            expiresAt: new Date(newDate.getTime() + 86400000),
          },
        ]);

        // Find most recent token for the user with sort option
        const found = await methods.findToken(
          { userId: recentUserId.toString() },
          { sort: { createdAt: -1 } },
        );

        expect(found).toBeDefined();
        expect(found?.token).toBe('new-token');
        expect(found?.createdAt.getTime()).toBe(newDate.getTime());
      });
    });

    test('should find oldest token with ascending sort', async () => {
      await run(async () => {
        const sortUserId = await newUser();

        const oldDate = new Date(Date.now() - 7200000);
        const midDate = new Date(Date.now() - 3600000);
        const newDate = new Date();

        await insertTokens([
          {
            token: 'sort-old',
            userId: sortUserId,
            email: 'sort@example.com',
            createdAt: oldDate,
            expiresAt: new Date(oldDate.getTime() + 86400000),
          },
          {
            token: 'sort-mid',
            userId: sortUserId,
            email: 'sort@example.com',
            createdAt: midDate,
            expiresAt: new Date(midDate.getTime() + 86400000),
          },
          {
            token: 'sort-new',
            userId: sortUserId,
            email: 'sort@example.com',
            createdAt: newDate,
            expiresAt: new Date(newDate.getTime() + 86400000),
          },
        ]);

        // Find oldest token with ascending sort
        const found = await methods.findToken(
          { userId: sortUserId.toString() },
          { sort: { createdAt: 1 } },
        );

        expect(found).toBeDefined();
        expect(found?.token).toBe('sort-old');
        expect(found?.createdAt.getTime()).toBe(oldDate.getTime());
      });
    });

    test('should handle multiple sort criteria', async () => {
      await run(async () => {
        const multiSortUserId = await newUser();
        const sameDate = new Date();

        await insertTokens([
          {
            token: 'token-a',
            userId: multiSortUserId,
            email: 'z@example.com',
            createdAt: sameDate,
            expiresAt: new Date(sameDate.getTime() + 86400000),
          },
          {
            token: 'token-b',
            userId: multiSortUserId,
            email: 'a@example.com',
            createdAt: sameDate,
            expiresAt: new Date(sameDate.getTime() + 86400000),
          },
          {
            token: 'token-c',
            userId: multiSortUserId,
            email: 'm@example.com',
            createdAt: new Date(Date.now() - 1000), // slightly older
            expiresAt: new Date(Date.now() + 86400000),
          },
        ]);

        // Sort by createdAt descending, then by email ascending
        const found = await methods.findToken(
          { userId: multiSortUserId.toString() },
          { sort: { createdAt: -1, email: 1 } },
        );

        expect(found).toBeDefined();
        // Should get token-b (same recent date but 'a@example.com' comes first alphabetically)
        expect(found?.token).toBe('token-b');
        expect(found?.email).toBe('a@example.com');
      });
    });

    test('should find token with projection option', async () => {
      await run(async () => {
        const projectionUserId = await newUser();

        await insertTokens([
          {
            token: 'projection-token',
            userId: projectionUserId,
            email: 'projection@example.com',
            identifier: 'oauth-projection',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 86400000),
          },
        ]);

        // Find token with projection to only include specific fields
        const found = await methods.findToken(
          { userId: projectionUserId.toString() },
          { projection: { token: 1, email: 1 } },
        );

        expect(found).toBeDefined();
        expect(found?.token).toBe('projection-token');
        expect(found?.email).toBe('projection@example.com');
        // Note: _id is usually included by default unless explicitly excluded
      });
    });

    test('should respect combined query options', async () => {
      await run(async () => {
        const combinedUserId = await newUser();

        // Create multiple tokens with different attributes
        await insertTokens([
          {
            token: 'combined-1',
            userId: combinedUserId,
            email: 'combined1@example.com',
            createdAt: new Date(Date.now() - 7200000),
            expiresAt: new Date(Date.now() + 86400000),
          },
          {
            token: 'combined-2',
            userId: combinedUserId,
            email: 'combined2@example.com',
            createdAt: new Date(Date.now() - 3600000),
            expiresAt: new Date(Date.now() + 86400000),
          },
          {
            token: 'combined-3',
            userId: combinedUserId,
            email: 'combined3@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 86400000),
          },
        ]);

        // Use multiple query options together
        const found = await methods.findToken(
          { userId: combinedUserId.toString() },
          {
            sort: { createdAt: -1 },
            projection: { token: 1, createdAt: 1 },
          },
        );

        expect(found).toBeDefined();
        expect(found?.token).toBe('combined-3'); // Most recent
        expect(found?.createdAt).toBeDefined();
      });
    });
  });

  describe('updateToken', () => {
    let updateUserId: string;

    beforeEach(async () => {
      await run(async () => {
        updateUserId = await newUser();
        await insertTokens([
          {
            token: 'update-token',
            userId: updateUserId,
            email: 'update@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);
      });
    });

    test('should update token by token value', async () => {
      await run(async () => {
        const updated = await methods.updateToken(
          { token: 'update-token' },
          { email: 'newemail@example.com' },
        );

        expect(updated).toBeDefined();
        expect(updated?.email).toBe('newemail@example.com');
        expect(updated?.userId.toString()).toBe(updateUserId.toString()); // Unchanged
      });
    });

    test('should update token by userId', async () => {
      await run(async () => {
        const updated = await methods.updateToken(
          { userId: updateUserId.toString() },
          { email: 'newemail@example.com' },
        );

        expect(updated).toBeDefined();
        expect(updated?.email).toBe('newemail@example.com');
        expect(updated?.token).toBe('update-token'); // Unchanged
      });
    });

    test('should return null for non-existent token', async () => {
      await run(async () => {
        const updated = await methods.updateToken(
          { token: 'non-existent' },
          { email: 'newemail@example.com' },
        );

        expect(updated).toBeNull();
      });
    });

    test('should update expiresAt when expiresIn is provided', async () => {
      await run(async () => {
        const beforeUpdate = Date.now();
        const newExpiresIn = 7200;

        const updated = await methods.updateToken(
          { token: 'update-token' },
          { expiresIn: newExpiresIn },
        );

        const afterUpdate = Date.now();

        expect(updated).toBeDefined();
        expect(updated?.expiresAt).toBeDefined();

        const expectedMinExpiry = beforeUpdate + newExpiresIn * 1000;
        const expectedMaxExpiry = afterUpdate + newExpiresIn * 1000;

        expect(updated!.expiresAt.getTime()).toBeGreaterThanOrEqual(expectedMinExpiry);
        expect(updated!.expiresAt.getTime()).toBeLessThanOrEqual(expectedMaxExpiry);
      });
    });

    test('should not modify expiresAt when expiresIn is not provided', async () => {
      await run(async () => {
        const [original] = await listTokens().where(eq(tokens.token, 'update-token'));
        const originalExpiresAt = original!.expiresAt.getTime();

        const updated = await methods.updateToken(
          { token: 'update-token' },
          { email: 'changed@example.com' },
        );

        expect(updated).toBeDefined();
        expect(updated?.email).toBe('changed@example.com');
        expect(updated!.expiresAt.getTime()).toBe(originalExpiresAt);
      });
    });
  });

  describe('deleteTokens', () => {
    let user1Id: string;
    let user2Id: string;
    let user3Id: string;
    let oauthUserId: string;

    beforeEach(async () => {
      await run(async () => {
        user1Id = await newUser();
        user2Id = await newUser();
        user3Id = await newUser();
        oauthUserId = await newUser();

        await insertTokens([
          {
            token: 'verify-token-1',
            userId: user1Id,
            email: 'user1@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'verify-token-2',
            userId: user2Id,
            email: 'user2@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'verify-token-3',
            userId: user3Id,
            email: 'user3@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'oauth-token',
            userId: oauthUserId,
            identifier: 'oauth-identifier-456',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);
      });
    });

    test('should delete only tokens matching specific token value', async () => {
      await run(async () => {
        const result = await methods.deleteTokens({ token: 'verify-token-1' });

        expect(result.deletedCount).toBe(1);

        // Verify other tokens still exist
        const remainingTokens = await listTokens();
        expect(remainingTokens).toHaveLength(3);
        expect(remainingTokens.find((tk) => tk.token === 'verify-token-2')).toBeDefined();
        expect(remainingTokens.find((tk) => tk.token === 'verify-token-3')).toBeDefined();
        expect(remainingTokens.find((tk) => tk.token === 'oauth-token')).toBeDefined();
      });
    });

    test('should delete only tokens matching specific userId', async () => {
      await run(async () => {
        // Create another token for user-1
        await insertTokens([
          {
            token: 'another-user-1-token',
            userId: user1Id,
            email: 'user1@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);

        const result = await methods.deleteTokens({ userId: user1Id.toString() });

        expect(result.deletedCount).toBe(2); // Both tokens for user-1

        const remainingTokens = await listTokens();
        expect(remainingTokens).toHaveLength(3);
        expect(remainingTokens.every((tk) => tk.userId?.toString() !== user1Id.toString())).toBe(
          true,
        );
      });
    });

    test('should delete only tokens matching specific email', async () => {
      await run(async () => {
        const result = await methods.deleteTokens({ email: 'user2@example.com' });

        expect(result.deletedCount).toBe(1);

        const remainingTokens = await listTokens();
        expect(remainingTokens).toHaveLength(3);
        expect(remainingTokens.find((tk) => tk.email === 'user2@example.com')).toBeUndefined();
      });
    });

    test('should delete only tokens matching specific identifier', async () => {
      await run(async () => {
        const result = await methods.deleteTokens({ identifier: 'oauth-identifier-456' });

        expect(result.deletedCount).toBe(1);

        const remainingTokens = await listTokens();
        expect(remainingTokens).toHaveLength(3);
        expect(
          remainingTokens.find((tk) => tk.identifier === 'oauth-identifier-456'),
        ).toBeUndefined();
      });
    });

    test('should delete tokens matching an identifier pattern', async () => {
      await run(async () => {
        await insertTokens([
          {
            token: 'action-access-token',
            userId: oauthUserId,
            type: 'oauth',
            identifier: `${oauthUserId.toString()}:action-1`,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'other-action-token',
            userId: oauthUserId,
            type: 'oauth',
            identifier: `${oauthUserId.toString()}:action-2`,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);

        const result = await methods.deleteTokens({
          type: 'oauth',
          identifier: /^[^:]+:action-1$/,
        });

        expect(result.deletedCount).toBe(1);

        const remaining = await listTokens().where(
          and(eq(tokens.userId, oauthUserId), eq(tokens.type, 'oauth')),
        );
        expect(remaining).toHaveLength(1);
        expect(remaining[0].identifier).toBe(`${oauthUserId.toString()}:action-2`);
      });
    });

    test('should not delete tokens when undefined fields are passed', async () => {
      await run(async () => {
        // This is the critical test case for the bug fix
        const result = await methods.deleteTokens({
          token: 'verify-token-1',
          identifier: undefined,
          userId: undefined,
          email: undefined,
        });

        expect(result.deletedCount).toBe(1); // Only the token with 'verify-token-1'

        const remainingTokens = await listTokens();
        expect(remainingTokens).toHaveLength(3);
      });
    });

    test('should delete only tokens with explicitly absent optional fields', async () => {
      await run(async () => {
        const legacyUserId = await newUser();
        await insertTokens([
          {
            token: 'legacy-reset-token',
            userId: legacyUserId,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'legacy-identified-token',
            userId: legacyUserId,
            identifier: 'oauth-legacy',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'typed-reset-token',
            userId: legacyUserId,
            type: 'password_reset',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);

        const result = await methods.deleteTokens({
          userId: legacyUserId.toString(),
          email: null,
          identifier: null,
          type: null,
        });

        expect(result.deletedCount).toBe(1);

        const remainingTokens = await listTokens().where(eq(tokens.userId, legacyUserId));
        expect(remainingTokens).toHaveLength(2);
        expect(remainingTokens.find((tk) => tk.token === 'legacy-reset-token')).toBeUndefined();
        expect(remainingTokens.find((tk) => tk.token === 'legacy-identified-token')).toBeDefined();
        expect(remainingTokens.find((tk) => tk.token === 'typed-reset-token')).toBeDefined();
      });
    });

    test('should only delete tokens matching ALL provided fields (AND semantics)', async () => {
      await run(async () => {
        await insertTokens([
          {
            token: 'extra-user2-token',
            userId: user2Id,
            email: 'different@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);

        const result = await methods.deleteTokens({
          token: 'verify-token-2',
          userId: user2Id.toString(),
        });

        expect(result.deletedCount).toBe(1);

        const remainingTokens = await listTokens();
        expect(remainingTokens).toHaveLength(4);
        expect(remainingTokens.find((tk) => tk.token === 'verify-token-1')).toBeDefined();
        expect(remainingTokens.find((tk) => tk.token === 'extra-user2-token')).toBeDefined();
      });
    });

    test('should delete tokens by type and userId together', async () => {
      await run(async () => {
        await insertTokens([
          {
            token: 'mcp-oauth-token',
            userId: oauthUserId,
            type: 'mcp_oauth',
            identifier: 'mcp:test-server',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'mcp-refresh-token',
            userId: oauthUserId,
            type: 'mcp_oauth_refresh',
            identifier: 'mcp:test-server:refresh',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);

        const result = await methods.deleteTokens({
          userId: oauthUserId.toString(),
          type: 'mcp_oauth',
          identifier: 'mcp:test-server',
        });

        expect(result.deletedCount).toBe(1);

        const remaining = await listTokens().where(eq(tokens.userId, oauthUserId));
        expect(remaining).toHaveLength(2);
        expect(remaining.find((tk) => tk.type === 'mcp_oauth')).toBeUndefined();
        expect(remaining.find((tk) => tk.type === 'mcp_oauth_refresh')).toBeDefined();
      });
    });

    test('should not delete cross-user tokens with matching identifier', async () => {
      await run(async () => {
        const userAId = await newUser();
        const userBId = await newUser();

        await insertTokens([
          {
            token: 'user-a-mcp',
            userId: userAId,
            type: 'mcp_oauth',
            identifier: 'mcp:shared-server',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
          {
            token: 'user-b-mcp',
            userId: userBId,
            type: 'mcp_oauth',
            identifier: 'mcp:shared-server',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);

        await methods.deleteTokens({
          userId: userAId.toString(),
          type: 'mcp_oauth',
          identifier: 'mcp:shared-server',
        });

        const userBTokens = await listTokens().where(eq(tokens.userId, userBId));
        expect(userBTokens).toHaveLength(1);
        expect(userBTokens[0].token).toBe('user-b-mcp');
      });
    });

    test('should throw error when no query parameters provided', async () => {
      await run(async () => {
        await expect(methods.deleteTokens({})).rejects.toThrow(
          'At least one query parameter must be provided',
        );

        // Verify no tokens were deleted
        const remaining = await listTokens();
        expect(remaining).toHaveLength(4);
      });
    });

    test('should handle deletion when no tokens match', async () => {
      await run(async () => {
        const result = await methods.deleteTokens({ token: 'non-existent-token' });

        expect(result.deletedCount).toBe(0);

        // Verify all tokens still exist
        const remaining = await listTokens();
        expect(remaining).toHaveLength(4);
      });
    });

    test('should handle email verification scenario correctly', async () => {
      await run(async () => {
        // This simulates the exact scenario from the bug report
        // Multiple users register and get verification tokens
        const newUser1Id = await newUser();
        const newUser2Id = await newUser();
        const newUser3Id = await newUser();

        await insertTokens([
          {
            token: 'email-verify-token-1',
            userId: newUser1Id,
            email: 'newuser1@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 86400000), // 24 hours
          },
          {
            token: 'email-verify-token-2',
            userId: newUser2Id,
            email: 'newuser2@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 86400000),
          },
          {
            token: 'email-verify-token-3',
            userId: newUser3Id,
            email: 'newuser3@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 86400000),
          },
        ]);

        // User 2 verifies their email - only their token should be deleted
        const result = await methods.deleteTokens({ token: 'email-verify-token-2' });

        expect(result.deletedCount).toBe(1);

        // Verify other users' tokens still exist
        const remainingTokens = (await listTokens()).filter((tk) =>
          /^email-verify-token-/.test(tk.token),
        );
        expect(remainingTokens).toHaveLength(2);
        expect(remainingTokens.find((tk) => tk.token === 'email-verify-token-1')).toBeDefined();
        expect(remainingTokens.find((tk) => tk.token === 'email-verify-token-3')).toBeDefined();
        expect(remainingTokens.find((tk) => tk.token === 'email-verify-token-2')).toBeUndefined();
      });
    });
  });

  describe('Email Normalization', () => {
    let normUserId: string;

    beforeEach(async () => {
      await run(async () => {
        normUserId = await newUser();

        // Create token with lowercase email (as stored in DB)
        await insertTokens([
          {
            token: 'norm-token-1',
            userId: normUserId,
            email: 'john.doe@example.com',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        ]);
      });
    });

    describe('findToken email normalization', () => {
      test('should find token by email with different case (case-insensitive)', async () => {
        await run(async () => {
          const foundUpper = await methods.findToken({ email: 'JOHN.DOE@EXAMPLE.COM' });
          const foundMixed = await methods.findToken({ email: 'John.Doe@Example.COM' });
          const foundLower = await methods.findToken({ email: 'john.doe@example.com' });

          expect(foundUpper).toBeDefined();
          expect(foundUpper?.token).toBe('norm-token-1');

          expect(foundMixed).toBeDefined();
          expect(foundMixed?.token).toBe('norm-token-1');

          expect(foundLower).toBeDefined();
          expect(foundLower?.token).toBe('norm-token-1');
        });
      });

      test('should find token by email with leading/trailing whitespace', async () => {
        await run(async () => {
          const foundWithSpaces = await methods.findToken({ email: '  john.doe@example.com  ' });
          const foundWithTabs = await methods.findToken({ email: '\tjohn.doe@example.com\t' });

          expect(foundWithSpaces).toBeDefined();
          expect(foundWithSpaces?.token).toBe('norm-token-1');

          expect(foundWithTabs).toBeDefined();
          expect(foundWithTabs?.token).toBe('norm-token-1');
        });
      });

      test('should find token by email with both case difference and whitespace', async () => {
        await run(async () => {
          const found = await methods.findToken({ email: '  JOHN.DOE@EXAMPLE.COM  ' });

          expect(found).toBeDefined();
          expect(found?.token).toBe('norm-token-1');
        });
      });

      test('should find token with combined email and other criteria', async () => {
        await run(async () => {
          const found = await methods.findToken({
            userId: normUserId.toString(),
            email: 'John.Doe@Example.COM',
          });

          expect(found).toBeDefined();
          expect(found?.token).toBe('norm-token-1');
        });
      });
    });

    describe('deleteTokens email normalization', () => {
      test('should delete token by email with different case', async () => {
        await run(async () => {
          const result = await methods.deleteTokens({ email: 'JOHN.DOE@EXAMPLE.COM' });

          expect(result.deletedCount).toBe(1);

          const remaining = await listTokens();
          expect(remaining).toHaveLength(0);
        });
      });

      test('should delete token by email with whitespace', async () => {
        await run(async () => {
          const result = await methods.deleteTokens({ email: '  john.doe@example.com  ' });

          expect(result.deletedCount).toBe(1);

          const remaining = await listTokens();
          expect(remaining).toHaveLength(0);
        });
      });

      test('should delete token by email with case and whitespace combined', async () => {
        await run(async () => {
          const result = await methods.deleteTokens({ email: '  John.Doe@EXAMPLE.COM  ' });

          expect(result.deletedCount).toBe(1);

          const remaining = await listTokens();
          expect(remaining).toHaveLength(0);
        });
      });

      test('should only delete matching token when using normalized email', async () => {
        await run(async () => {
          // Create additional token with different email
          const otherUserId = await newUser();
          await insertTokens([
            {
              token: 'norm-token-2',
              userId: otherUserId,
              email: 'jane.doe@example.com',
              createdAt: new Date(),
              expiresAt: new Date(Date.now() + 3600000),
            },
          ]);

          const result = await methods.deleteTokens({ email: 'JOHN.DOE@EXAMPLE.COM' });

          expect(result.deletedCount).toBe(1);

          const remaining = await listTokens();
          expect(remaining).toHaveLength(1);
          expect(remaining[0].email).toBe('jane.doe@example.com');
        });
      });
    });

    describe('Email verification flow with normalization', () => {
      test('should handle OpenID provider email case mismatch scenario', async () => {
        await run(async () => {
          /**
           * Simulate the exact bug scenario:
           * 1. User registers with email stored as lowercase
           * 2. OpenID provider returns email with different casing
           * 3. System should still find and delete the correct token
           */
          const userId = await newUser();

          // Token created during registration (email stored lowercase)
          await insertTokens([
            {
              token: 'verification-token',
              userId,
              email: 'user@company.com',
              createdAt: new Date(),
              expiresAt: new Date(Date.now() + 86400000),
            },
          ]);

          // OpenID provider returns email with different case
          const emailFromProvider = 'User@Company.COM';

          // Should find the token despite case mismatch
          const found = await methods.findToken({ email: emailFromProvider });
          expect(found).toBeDefined();
          expect(found?.token).toBe('verification-token');

          // Should delete the token despite case mismatch
          const deleted = await methods.deleteTokens({ email: emailFromProvider });
          expect(deleted.deletedCount).toBe(1);
        });
      });

      test('should handle resend verification email with case mismatch', async () => {
        await run(async () => {
          const userId = await newUser();

          // Old verification token
          await insertTokens([
            {
              token: 'old-verification',
              userId,
              email: 'john.smith@enterprise.com',
              createdAt: new Date(Date.now() - 3600000),
              expiresAt: new Date(Date.now() + 82800000),
            },
          ]);

          // User requests resend with different email casing
          const userInputEmail = '  John.Smith@ENTERPRISE.COM  ';

          // Delete old tokens for this email
          const deleted = await methods.deleteTokens({ email: userInputEmail });
          expect(deleted.deletedCount).toBe(1);

          // Verify token was actually deleted
          const remaining = await listTokens().where(eq(tokens.userId, userId));
          expect(remaining).toHaveLength(0);
        });
      });
    });
  });
});
