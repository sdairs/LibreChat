const { v7: uuidv7 } = require('uuid');
const { setDbForTests, runAsSystem, SystemCapabilities } = require('@librechat/data-schemas');
const { createTestDb, truncateAllTables } = require('@librechat/data-schemas/testing');
const { SystemRoles, PrincipalType } = require('librechat-data-provider');

const db = require('~/models');
const {
  seedSystemGrants,
  grantCapability,
  revokeCapability,
  hasCapabilityForPrincipals,
  getCapabilitiesForPrincipal,
} = db;

const newId = () => uuidv7();

let t;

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

/** PG port of `SystemGrant.find({ principalType, principalId }).lean()`. */
const grantsFor = (principalType, principalId, tenantId) =>
  getCapabilitiesForPrincipal({ principalType, principalId, tenantId });

/** PG port of `SystemGrant.findOne({ principalType, principalId, capability }).lean()`. */
const findGrant = async (principalType, principalId, capability, tenantId) =>
  (await grantsFor(principalType, principalId, tenantId)).find((g) => g.capability === capability);

describe('SystemGrant methods', () => {
  describe('seedSystemGrants', () => {
    it('seeds all capabilities for the ADMIN role', async () => {
      await seedSystemGrants();

      const grants = await grantsFor(PrincipalType.ROLE, SystemRoles.ADMIN);

      const expectedCount = Object.values(SystemCapabilities).length;
      expect(grants).toHaveLength(expectedCount);

      const capabilities = grants.map((g) => g.capability).sort();
      const expected = Object.values(SystemCapabilities).sort();
      expect(capabilities).toEqual(expected);
    });

    it('is idempotent — calling twice does not duplicate grants', async () => {
      await seedSystemGrants();
      await seedSystemGrants();

      const grants = await grantsFor(PrincipalType.ROLE, SystemRoles.ADMIN);

      expect(grants).toHaveLength(Object.values(SystemCapabilities).length);
    });

    it('seeds grants at platform level (empty tenant scope)', async () => {
      await seedSystemGrants();

      const grants = await grantsFor(PrincipalType.ROLE, SystemRoles.ADMIN);

      // Platform-level grants persist `tenant_id = ''` (p2-schema §1.5) — the PG parity of Mongo's
      // absent `tenantId` field.
      expect(grants.every((g) => g.tenantId === '')).toBe(true);
    });
  });

  describe('grantCapability / revokeCapability', () => {
    it('grants a capability to a user', async () => {
      const userId = newId();

      await grantCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_USERS,
      });

      const grant = await findGrant(PrincipalType.USER, userId, SystemCapabilities.READ_USERS);

      expect(grant).toBeTruthy();
      expect(grant.grantedAt).toBeInstanceOf(Date);
    });

    it('upsert does not create duplicates', async () => {
      const userId = newId();

      await grantCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_USERS,
      });

      await grantCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_USERS,
      });

      const grants = (await grantsFor(PrincipalType.USER, userId)).filter(
        (g) => g.capability === SystemCapabilities.READ_USERS,
      );

      expect(grants).toHaveLength(1);
    });

    it('revokes a capability', async () => {
      const userId = newId();

      await grantCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_USERS,
      });

      await revokeCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_USERS,
      });

      const grant = await findGrant(PrincipalType.USER, userId, SystemCapabilities.READ_USERS);

      expect(grant).toBeUndefined();
    });
  });

  describe('hasCapabilityForPrincipals', () => {
    it('returns true when role principal has the capability', async () => {
      await seedSystemGrants();

      const principals = [
        { principalType: PrincipalType.USER, principalId: newId() },
        { principalType: PrincipalType.ROLE, principalId: SystemRoles.ADMIN },
        { principalType: PrincipalType.PUBLIC },
      ];

      const result = await hasCapabilityForPrincipals({
        principals,
        capability: SystemCapabilities.ACCESS_ADMIN,
      });

      expect(result).toBe(true);
    });

    it('returns false when no principal has the capability', async () => {
      const principals = [
        { principalType: PrincipalType.USER, principalId: newId() },
        { principalType: PrincipalType.ROLE, principalId: SystemRoles.USER },
        { principalType: PrincipalType.PUBLIC },
      ];

      const result = await hasCapabilityForPrincipals({
        principals,
        capability: SystemCapabilities.ACCESS_ADMIN,
      });

      expect(result).toBe(false);
    });

    it('returns false for an empty principals list', async () => {
      const result = await hasCapabilityForPrincipals({
        principals: [],
        capability: SystemCapabilities.ACCESS_ADMIN,
      });

      expect(result).toBe(false);
    });

    it('ignores PUBLIC principals', async () => {
      const result = await hasCapabilityForPrincipals({
        principals: [{ principalType: PrincipalType.PUBLIC }],
        capability: SystemCapabilities.ACCESS_ADMIN,
      });

      expect(result).toBe(false);
    });

    it('matches user-level grants', async () => {
      const userId = newId();

      await grantCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_CONFIGS,
      });

      const principals = [
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.ROLE, principalId: SystemRoles.USER },
        { principalType: PrincipalType.PUBLIC },
      ];

      const result = await hasCapabilityForPrincipals({
        principals,
        capability: SystemCapabilities.READ_CONFIGS,
      });

      expect(result).toBe(true);
    });

    it('matches group-level grants', async () => {
      const groupId = newId();

      await grantCapability({
        principalType: PrincipalType.GROUP,
        principalId: groupId,
        capability: SystemCapabilities.READ_USAGE,
      });

      const principals = [
        { principalType: PrincipalType.USER, principalId: newId() },
        { principalType: PrincipalType.GROUP, principalId: groupId },
        { principalType: PrincipalType.PUBLIC },
      ];

      const result = await hasCapabilityForPrincipals({
        principals,
        capability: SystemCapabilities.READ_USAGE,
      });

      expect(result).toBe(true);
    });
  });

  describe('getCapabilitiesForPrincipal', () => {
    it('lists all capabilities for a principal', async () => {
      await seedSystemGrants();

      const grants = await getCapabilitiesForPrincipal({
        principalType: PrincipalType.ROLE,
        principalId: SystemRoles.ADMIN,
      });

      expect(grants).toHaveLength(Object.values(SystemCapabilities).length);
    });

    it('returns empty array for a principal with no grants', async () => {
      const grants = await getCapabilitiesForPrincipal({
        principalType: PrincipalType.ROLE,
        principalId: SystemRoles.USER,
      });

      expect(grants).toHaveLength(0);
    });
  });

  describe('principalId round-trips', () => {
    it('grant is found by hasCapabilityForPrincipals', async () => {
      const userId = newId();

      await grantCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_USAGE,
      });

      const result = await hasCapabilityForPrincipals({
        principals: [{ principalType: PrincipalType.USER, principalId: userId }],
        capability: SystemCapabilities.READ_USAGE,
      });

      expect(result).toBe(true);
    });

    it('revoke removes the grant', async () => {
      const userId = newId();

      await grantCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_USAGE,
      });

      await revokeCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_USAGE,
      });

      const result = await hasCapabilityForPrincipals({
        principals: [{ principalType: PrincipalType.USER, principalId: userId }],
        capability: SystemCapabilities.READ_USAGE,
      });

      expect(result).toBe(false);
    });

    it('getCapabilitiesForPrincipal returns the grant', async () => {
      const userId = newId();

      await grantCapability({
        principalType: PrincipalType.USER,
        principalId: userId,
        capability: SystemCapabilities.READ_USAGE,
      });

      const grants = await getCapabilitiesForPrincipal({
        principalType: PrincipalType.USER,
        principalId: userId,
      });

      expect(grants).toHaveLength(1);
      expect(grants[0].capability).toBe(SystemCapabilities.READ_USAGE);
    });
  });

  describe('tenant scoping', () => {
    // Cross-tenant reads run under `runAsSystem` so RLS is inert and the application-level
    // `tenantScope` predicate is the subject (conventions §8).
    it('tenant-scoped grant does not match platform-level query', async () => {
      await runAsSystem(async () => {
        const userId = newId();

        await grantCapability({
          principalType: PrincipalType.USER,
          principalId: userId,
          capability: SystemCapabilities.READ_CONFIGS,
          tenantId: 'tenant-1',
        });

        const result = await hasCapabilityForPrincipals({
          principals: [{ principalType: PrincipalType.USER, principalId: userId }],
          capability: SystemCapabilities.READ_CONFIGS,
        });

        expect(result).toBe(false);
      });
    });

    it('tenant-scoped grant matches same-tenant query', async () => {
      await runAsSystem(async () => {
        const userId = newId();

        await grantCapability({
          principalType: PrincipalType.USER,
          principalId: userId,
          capability: SystemCapabilities.READ_CONFIGS,
          tenantId: 'tenant-1',
        });

        const result = await hasCapabilityForPrincipals({
          principals: [{ principalType: PrincipalType.USER, principalId: userId }],
          capability: SystemCapabilities.READ_CONFIGS,
          tenantId: 'tenant-1',
        });

        expect(result).toBe(true);
      });
    });

    it('tenant-scoped grant does not match different tenant', async () => {
      await runAsSystem(async () => {
        const userId = newId();

        await grantCapability({
          principalType: PrincipalType.USER,
          principalId: userId,
          capability: SystemCapabilities.READ_CONFIGS,
          tenantId: 'tenant-1',
        });

        const result = await hasCapabilityForPrincipals({
          principals: [{ principalType: PrincipalType.USER, principalId: userId }],
          capability: SystemCapabilities.READ_CONFIGS,
          tenantId: 'tenant-2',
        });

        expect(result).toBe(false);
      });
    });
  });
});
