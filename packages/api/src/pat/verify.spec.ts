import { createMethods, setDbForTests } from '@librechat/data-schemas';
import { createTestDb, seedUser, truncateAllTables } from '@librechat/data-schemas/testing';
import { SystemRoles } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import { createPatVerify } from './verify';

// The published `./testing` subpath ships no `.d.ts`, so the handle loses the opaque brand that
// setDbForTests expects — bridge the two views with one widening assertion (dist-types gap).
const injectTestDb = setDbForTests as (handle: unknown) => void;

let t: Awaited<ReturnType<typeof createTestDb>>;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  t = await createTestDb();
  injectTestDb(t.app);
  methods = createMethods();
});

afterAll(async () => {
  injectTestDb(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('createPatVerify', () => {
  const buildVerify = (overrides: Partial<Parameters<typeof createPatVerify>[0]> = {}) =>
    createPatVerify({
      validatePat: methods.validatePat,
      getUserById: methods.getUserById,
      updateUser: methods.updateUser,
      ...overrides,
    });

  test('returns a normalized user for a valid token, with no secret fields', async () => {
    const userId = await seedUser(t.db, { role: SystemRoles.USER, password: 'hashed' });
    const { token, id } = await methods.createPat({ userId, name: 'v' });

    const result = await buildVerify()(token);

    expect(result).not.toBeNull();
    expect(result?.patId).toBe(id);
    expect(result?.user.id).toBe(userId);
    expect(result?.user.id).toBe(String(result?.user._id));
    expect(result?.user.idOnTheSource).toBeNull();
    expect(result?.user.role).toBe(SystemRoles.USER);
    expect(result?.user).not.toHaveProperty('password');
    expect(result?.user).not.toHaveProperty('totpSecret');
  });

  test('backfills a missing role to USER and persists it', async () => {
    const userId = await seedUser(t.db, { role: SystemRoles.USER });
    const { token } = await methods.createPat({ userId, name: 'v' });

    const updateUser = jest.fn(methods.updateUser);
    const getUserById = async (id: string, fields?: string | string[] | null) => {
      const user = await methods.getUserById(id, fields);
      if (user) {
        delete (user as Partial<IUser>).role;
      }
      return user;
    };

    const result = await buildVerify({ getUserById, updateUser })(token);

    expect(result?.user.role).toBe(SystemRoles.USER);
    expect(updateUser).toHaveBeenCalledWith(userId, { role: SystemRoles.USER });
  });

  test('returns null for a non-lcp_ token without hitting the DB', async () => {
    const validatePat = jest.fn(methods.validatePat);
    const result = await buildVerify({ validatePat })('sk-' + 'a'.repeat(64));
    expect(result).toBeNull();
    expect(validatePat).not.toHaveBeenCalled();
  });

  test('returns null for an unknown/invalid token', async () => {
    expect(await buildVerify()('lcp_' + 'f'.repeat(64))).toBeNull();
  });

  test('returns null for an expired token', async () => {
    const userId = await seedUser(t.db);
    const { token } = await methods.createPat({
      userId,
      name: 'expired',
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(await buildVerify()(token)).toBeNull();
  });

  test('returns null when the token is valid but the user is gone', async () => {
    const userId = await seedUser(t.db);
    const { token } = await methods.createPat({ userId, name: 'orphan' });
    const getUserById = async () => null;
    expect(await buildVerify({ getUserById })(token)).toBeNull();
  });
});
