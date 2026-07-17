import mongoose, { Types } from 'mongoose';
import { logger, createMethods, setDbForTests } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import { createTestDb, seedUser, truncateAllTables } from '@librechat/data-schemas/testing';
import type { IUser, UserMethods } from '@librechat/data-schemas';
import { recordOpenIDUserLookup } from '~/app/metrics';
import { findOpenIDUser, getOpenIdEmail, getOpenIdIssuer, normalizeOpenIdIssuer } from './openid';

function newId() {
  return new Types.ObjectId();
}

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    warn: jest.fn(),
    info: jest.fn(),
  },
}));

jest.mock('~/app/metrics', () => ({
  isMetricsConfigured: jest.fn(() => true),
  recordOpenIDUserLookup: jest.fn(),
}));

describe('normalizeOpenIdIssuer', () => {
  it('normalizes blank, trailing-slash, and discovery-document issuers', () => {
    expect(normalizeOpenIdIssuer('')).toBeUndefined();
    expect(normalizeOpenIdIssuer('   ')).toBeUndefined();
    expect(normalizeOpenIdIssuer('https://issuer.example.com/')).toBe('https://issuer.example.com');
    expect(
      normalizeOpenIdIssuer('https://issuer.example.com/.well-known/openid-configuration/'),
    ).toBe('https://issuer.example.com');
    expect(
      normalizeOpenIdIssuer('https://issuer.example.com/realm/.well-known/openid-configuration'),
    ).toBe('https://issuer.example.com/realm');
  });
});

describe('getOpenIdIssuer', () => {
  const originalOpenIdIssuer = process.env.OPENID_ISSUER;

  afterEach(() => {
    if (originalOpenIdIssuer == null) {
      delete process.env.OPENID_ISSUER;
      return;
    }

    process.env.OPENID_ISSUER = originalOpenIdIssuer;
  });

  it('prefers token issuer and falls back to metadata and env issuer', () => {
    process.env.OPENID_ISSUER = 'https://env.example.com/.well-known/openid-configuration';

    expect(
      getOpenIdIssuer(
        { iss: 'https://token.example.com/' },
        { serverMetadata: () => ({ issuer: 'https://metadata.example.com' }) },
      ),
    ).toBe('https://token.example.com');
    expect(
      getOpenIdIssuer({}, { serverMetadata: () => ({ issuer: 'https://metadata.example.com/' }) }),
    ).toBe('https://metadata.example.com');
    expect(getOpenIdIssuer({})).toBe('https://env.example.com');
  });
});

describe('findOpenIDUser', () => {
  let mockFindUser: jest.MockedFunction<UserMethods['findUser']>;
  const originalOpenIdIssuer = process.env.OPENID_ISSUER;
  const issuer = 'https://issuer.example.com';

  beforeEach(() => {
    mockFindUser = jest.fn();
    delete process.env.OPENID_ISSUER;
    jest.clearAllMocks();
    (logger.warn as jest.Mock).mockClear();
    (logger.info as jest.Mock).mockClear();
  });

  afterAll(() => {
    if (originalOpenIdIssuer == null) {
      delete process.env.OPENID_ISSUER;
      return;
    }
    process.env.OPENID_ISSUER = originalOpenIdIssuer;
  });

  describe('Primary condition searches', () => {
    it('should find user by openidId', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
      expect(recordOpenIDUserLookup).toHaveBeenCalledWith('found', expect.any(Number));
    });

    it('should find user by idOnTheSource', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        idOnTheSource: 'source_123',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        idOnTheSource: 'source_123',
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(1, {
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(mockFindUser).toHaveBeenNthCalledWith(2, {
        idOnTheSource: 'source_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should find user by both openidId and idOnTheSource', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        idOnTheSource: 'source_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        idOnTheSource: 'source_123',
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledTimes(1);
      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should bind primary lookup to issuer', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com/',
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should allow legacy issuer-less lookup only for the configured OpenID login issuer', async () => {
      process.env.OPENID_ISSUER = 'https://issuer.example.com/';
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
        findUser: mockFindUser,
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(1, {
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
      });
      expect(mockFindUser).toHaveBeenNthCalledWith(2, {
        openidId: 'openid_123',
        openidIssuer: { $exists: false },
      });
      expect(result).toEqual({
        user: { ...mockUser, openidIssuer: 'https://issuer.example.com' },
        error: null,
        migration: true,
      });
    });

    it('should allow legacy issuer-less lookup when login issuer is a discovery document URL', async () => {
      process.env.OPENID_ISSUER = 'https://issuer.example.com/.well-known/openid-configuration';
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
        findUser: mockFindUser,
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(1, {
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
      });
      expect(mockFindUser).toHaveBeenNthCalledWith(2, {
        openidId: 'openid_123',
        openidIssuer: { $exists: false },
      });
      expect(result).toEqual({
        user: { ...mockUser, openidIssuer: 'https://issuer.example.com' },
        error: null,
        migration: true,
      });
    });

    it('should skip primary ID lookup when issuer context is missing', async () => {
      mockFindUser.mockResolvedValueOnce(null);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        idOnTheSource: 'source_123',
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledTimes(1);
      expect(mockFindUser).toHaveBeenCalledWith({ email: 'user@example.com' });
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });
  });

  describe('Email-based searches', () => {
    it('should find user by email when primary conditions fail and openidId matches', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(1, {
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(mockFindUser).toHaveBeenNthCalledWith(2, {
        email: 'user@example.com',
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should return null user when email is not found', async () => {
      mockFindUser
        .mockResolvedValueOnce(null) // Primary condition fails
        .mockResolvedValueOnce(null); // Email search fails

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });

    it('should not search by email if not provided', async () => {
      mockFindUser.mockResolvedValueOnce(null);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
      });

      expect(mockFindUser).toHaveBeenCalledTimes(1);
      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });
  });

  describe('Provider conflict handling', () => {
    it('should return error when user has different provider', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'google',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser
        .mockResolvedValueOnce(null) // Primary condition fails
        .mockResolvedValueOnce(mockUser); // Email search finds user with different provider

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });

    it('should reject email fallback when existing openidId does not match token sub', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_456',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });

    it('should allow email fallback when existing openidId matches token sub', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should reject email fallback when stored openidIssuer does not match token issuer', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: 'https://issuer-a.example.com',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer-b.example.com',
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });

    it('should reject legacy email fallback when token issuer is not the configured OpenID login issuer', async () => {
      process.env.OPENID_ISSUER = 'https://issuer-a.example.com';
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer-b.example.com',
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });
  });

  describe('User migration scenarios', () => {
    it('should prepare user for migration when email exists without openidId', async () => {
      const mockUser: IUser = {
        _id: newId(),
        email: 'user@example.com',
        username: 'testuser',
        // No provider and no openidId - needs migration
      } as IUser;

      mockFindUser
        .mockResolvedValueOnce(null) // Primary condition fails
        .mockResolvedValueOnce(mockUser); // Email search finds user without openidId

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: {
          ...mockUser,
          provider: 'openid',
          openidId: 'openid_123',
          openidIssuer: issuer,
        },
        error: null,
        migration: true,
      });
    });

    it('should persist issuer when migrating a user by email', async () => {
      const mockUser: IUser = {
        _id: newId(),
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: {
          ...mockUser,
          provider: 'openid',
          openidId: 'openid_123',
          openidIssuer: 'https://issuer.example.com',
        },
        error: null,
        migration: true,
      });
    });

    it('should reject when user already has a different openidId', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'existing_openid',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });

    it('should reject when user has no provider but a different openidId', async () => {
      const mockUser: IUser = {
        _id: newId(),
        openidId: 'existing_openid',
        email: 'user@example.com',
        username: 'testuser',
        // No provider field — tests a different branch than openid-provider mismatch
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });
  });

  describe('Custom strategy names', () => {
    it('should use custom strategy name in logs', async () => {
      const loggerWarn = logger.warn as jest.Mock;
      loggerWarn.mockClear();

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

      await findOpenIDUser({
        openidId: 'openid_123',
        findUser: mockFindUser,
        email: 'user@example.com',
        strategyName: 'customStrategy',
      });

      expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('[customStrategy]'));
    });

    it('should default to openid strategy name', async () => {
      const loggerWarn = logger.warn as jest.Mock;
      loggerWarn.mockClear();

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

      await findOpenIDUser({
        openidId: 'openid_123',
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('[openid]'));
    });
  });

  describe('Edge cases', () => {
    it('should handle empty string openidId', async () => {
      mockFindUser.mockResolvedValueOnce(null);

      const result = await findOpenIDUser({
        openidId: '',
        findUser: mockFindUser,
      });

      expect(mockFindUser).not.toHaveBeenCalled();
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });

    it('should handle empty string idOnTheSource', async () => {
      mockFindUser.mockResolvedValueOnce(null);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        idOnTheSource: '',
      });

      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });

    it('should handle both openidId and idOnTheSource as empty strings', async () => {
      await findOpenIDUser({
        openidId: '',
        findUser: mockFindUser,
        idOnTheSource: '',
        email: 'user@example.com',
      });

      // Should skip primary search and go directly to email search
      expect(mockFindUser).toHaveBeenCalledTimes(1);
      expect(mockFindUser).toHaveBeenCalledWith({ email: 'user@example.com' });
    });

    it('should pass email to findUser for case-insensitive lookup (findUser handles normalization)', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        email: 'User@Example.COM',
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(2, { email: 'User@Example.COM' });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should handle findUser throwing an error', async () => {
      mockFindUser.mockRejectedValueOnce(new Error('Database error'));

      await expect(
        findOpenIDUser({
          openidId: 'openid_123',
          openidIssuer: issuer,
          findUser: mockFindUser,
        }),
      ).rejects.toThrow('Database error');
      expect(recordOpenIDUserLookup).toHaveBeenCalledWith('error', expect.any(Number));
    });

    it('should reject email fallback when openidId is empty and user has a stored openidId', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'existing-real-id',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: '',
        findUser: mockFindUser,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledTimes(1);
      expect(mockFindUser).toHaveBeenCalledWith({ email: 'user@example.com' });
      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });
  });
});

// The published `./testing` subpath ships no `.d.ts`, so `createTestDb`'s handle loses the opaque
// brand that `setDbForTests` expects. Bridge the two views with one widening assertion.
const injectTestDb = setDbForTests as (handle: unknown) => void;

/**
 * Exercises `findOpenIDUser` against the real PG-backed `findUser` (users domain is PG now). The
 * former Mongo-only characterization (index-scan/IXSCAN health, `commandStarted` filter capture, the
 * legacy `openidIssuer: { $exists: false }` fallback) is dropped: those assert MongoDB query-plan
 * internals with no PG analog, and the PG `findUser` intentionally rejects the `$exists` operator, so
 * the legacy issuer-less migration path cannot run against PG (a fresh PG deployment has no
 * issuer-less rows to migrate). The findOpenIDUser query-sequence logic stays fully covered by the
 * `findUser`-mocked suites above.
 */
describe('findOpenIDUser Postgres resolution', () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let methods: ReturnType<typeof createMethods>;

  const issuer = 'https://issuer.example.com';
  const originalOpenIdIssuer = process.env.OPENID_ISSUER;

  beforeAll(async () => {
    t = await createTestDb();
    injectTestDb(t.app);
    methods = createMethods(mongoose);
  });

  afterAll(async () => {
    if (originalOpenIdIssuer == null) {
      delete process.env.OPENID_ISSUER;
    } else {
      process.env.OPENID_ISSUER = originalOpenIdIssuer;
    }
    injectTestDb(undefined);
    await t.drop();
  });

  beforeEach(async () => {
    process.env.OPENID_ISSUER = issuer;
    await truncateAllTables(t);
  });

  it('resolves a user by exact openidId + issuer against the real database', async () => {
    await seedUser(t.db, {
      email: 'target@example.com',
      provider: 'openid',
      openidId: 'target-sub',
      openidIssuer: issuer,
      idOnTheSource: 'target-oid',
    });

    const findUserSpy = jest.fn(methods.findUser);
    const result = await findOpenIDUser({
      openidId: 'target-sub',
      idOnTheSource: 'target-oid',
      openidIssuer: issuer,
      findUser: findUserSpy,
    });

    expect(result.user?.email).toBe('target@example.com');
    expect(result.migration).toBe(false);
    // The exact-issuer hit resolves on the first lookup — no idOnTheSource or legacy fallbacks.
    expect(findUserSpy).toHaveBeenCalledTimes(1);
    expect(findUserSpy).toHaveBeenCalledWith({ openidId: 'target-sub', openidIssuer: issuer });
  });
});

describe('getOpenIdEmail', () => {
  const originalEmailClaim = process.env.OPENID_EMAIL_CLAIM;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.OPENID_EMAIL_CLAIM;
  });

  afterAll(() => {
    if (originalEmailClaim == null) {
      delete process.env.OPENID_EMAIL_CLAIM;
      return;
    }
    process.env.OPENID_EMAIL_CLAIM = originalEmailClaim;
  });

  it('uses the default claim order', () => {
    expect(
      getOpenIdEmail({
        email: 'user@example.com',
        preferred_username: 'preferred@example.com',
        upn: 'upn@example.com',
      }),
    ).toBe('user@example.com');
  });

  it('returns undefined when default claims are absent', () => {
    expect(getOpenIdEmail({})).toBeUndefined();
  });

  it('skips empty fallback claims', () => {
    expect(
      getOpenIdEmail({
        email: '',
        preferred_username: 'preferred@example.com',
        upn: 'upn@example.com',
      }),
    ).toBe('preferred@example.com');
  });

  it('uses OPENID_EMAIL_CLAIM when present', () => {
    process.env.OPENID_EMAIL_CLAIM = 'custom_identifier';

    expect(
      getOpenIdEmail({
        email: 'user@example.com',
        custom_identifier: 'agent@corp.example.com',
      }),
    ).toBe('agent@corp.example.com');
  });

  it('falls back with a warning when OPENID_EMAIL_CLAIM is missing', () => {
    process.env.OPENID_EMAIL_CLAIM = 'missing_identifier';

    expect(getOpenIdEmail({ email: 'user@example.com' }, 'remoteAgentAuth')).toBe(
      'user@example.com',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('OPENID_EMAIL_CLAIM="missing_identifier" not present in userinfo'),
    );
  });

  it('falls back with a warning when OPENID_EMAIL_CLAIM is not a string', () => {
    process.env.OPENID_EMAIL_CLAIM = 'groups';

    expect(getOpenIdEmail({ email: 'user@example.com', groups: ['a'] })).toBe('user@example.com');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'OPENID_EMAIL_CLAIM="groups" resolved to a non-string value (type: object)',
      ),
    );
  });
});
