import mongoose from 'mongoose';
import {
  ResourceType,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
} from 'librechat-data-provider';

import type { TestDb } from '~/testing';

import { createTestDb, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { createAclEntryMethods } from './aclEntry';
import { aclEntries } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

/**
 * Parity spec — the ACL read paths filter `permBits` with an `IN` expansion
 * (`permissionBitSupersets`) rather than a native bitwise operator (the fork was migrated off
 * Mongo's `$bitsAllSet`, unsupported on some backends). These cases assert the SQL results match a
 * pure JS oracle for superset semantics: a query for mask `R` matches exactly the entries whose
 * `permBits & R === R`.
 */

let t: TestDb;
let methods: ReturnType<typeof createAclEntryMethods>;

/** Enough entries to exercise real query planning without bloating CI runtime. */
const FIXTURE_SIZE = 256;

const ALL_BITS =
  PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createAclEntryMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

function sortedStrings(ids: Array<{ toString(): string }>): string[] {
  return ids.map((id) => id.toString()).sort();
}

/** The literal superset oracle: every `v` in `[0, 15]` whose bits include `required`. */
function oracleSupersets(required: number): number[] {
  const out: number[] = [];
  for (let v = 0; v <= ALL_BITS; v++) {
    if ((v & required) === required) {
      out.push(v);
    }
  }
  return out;
}

describe('ACL superset-filter parity (issue #12729, ported to Postgres)', () => {
  const userId = newId();

  describe('findAccessibleResources', () => {
    test.each([
      PermissionBits.VIEW,
      PermissionBits.EDIT,
      PermissionBits.DELETE,
      PermissionBits.SHARE,
      PermissionBits.VIEW | PermissionBits.EDIT,
      PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
      ALL_BITS,
    ])('returns exactly the superset-matching resources for bits=%i', async (bits) => {
      /** One resource per permBits value 0..15, repeated to FIXTURE_SIZE. */
      const rows = Array.from({ length: FIXTURE_SIZE }, (_, i) => ({
        id: newId(),
        principalType: PrincipalType.USER,
        principalId: userId,
        principalModel: PrincipalModel.USER,
        resourceType: ResourceType.AGENT,
        resourceId: newId(),
        permBits: i % 16,
        tenantId: getInsertTenantId(),
      }));
      const expectedPermBits = new Set(oracleSupersets(bits));
      const expectedResourceIds = rows
        .filter((r) => expectedPermBits.has(r.permBits))
        .map((r) => r.resourceId);
      await t.db.insert(aclEntries).values(rows);

      const current = await methods.findAccessibleResources(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.AGENT,
        bits,
      );

      expect(sortedStrings(current)).toEqual(expectedResourceIds.sort());
    });
  });

  describe('findPublicResourceIds', () => {
    test.each([
      PermissionBits.VIEW,
      PermissionBits.EDIT | PermissionBits.DELETE,
      PermissionBits.SHARE,
    ])('returns exactly the superset-matching public resources for bits=%i', async (bits) => {
      const rows = Array.from({ length: FIXTURE_SIZE }, (_, i) => ({
        id: newId(),
        principalType: PrincipalType.PUBLIC,
        resourceType: ResourceType.AGENT,
        resourceId: newId(),
        permBits: i % 16,
        tenantId: getInsertTenantId(),
      }));
      const expectedPermBits = new Set(oracleSupersets(bits));
      const expectedResourceIds = rows
        .filter((r) => expectedPermBits.has(r.permBits))
        .map((r) => r.resourceId);
      await t.db.insert(aclEntries).values(rows);

      const current = await methods.findPublicResourceIds(ResourceType.AGENT, bits);
      expect(sortedStrings(current)).toEqual(expectedResourceIds.sort());
    });
  });

  describe('hasPermission', () => {
    test('matches the superset oracle across every permBits pattern', async () => {
      const sharedResourceId = newId();
      /** One entry per permBits value (0..15) on the same resource, distinct principals. */
      const principalByBits = new Map<number, string>();
      const rows = [];
      for (let permBits = 0; permBits <= ALL_BITS; permBits++) {
        const principalId = newId();
        principalByBits.set(permBits, principalId);
        rows.push({
          id: newId(),
          principalType: PrincipalType.USER,
          principalId,
          principalModel: PrincipalModel.USER,
          resourceType: ResourceType.AGENT,
          resourceId: sharedResourceId,
          permBits,
          tenantId: getInsertTenantId(),
        });
      }
      await t.db.insert(aclEntries).values(rows);

      for (const required of [
        PermissionBits.VIEW,
        PermissionBits.EDIT,
        PermissionBits.DELETE,
        PermissionBits.SHARE,
        PermissionBits.VIEW | PermissionBits.EDIT,
        ALL_BITS,
      ]) {
        for (let permBits = 0; permBits <= ALL_BITS; permBits++) {
          const principalId = principalByBits.get(permBits)!;
          const expected = (permBits & required) === required;
          const actual = await methods.hasPermission(
            [{ principalType: PrincipalType.USER, principalId }],
            ResourceType.AGENT,
            sharedResourceId,
            required,
          );
          expect(actual).toBe(expected);
        }
      }
    });
  });

  describe('getSoleOwnedResourceIds', () => {
    test('matches the reference two-pass sole-ownership computation', async () => {
      const soleOwnedA = newId();
      const soleOwnedB = newId();
      const sharedOwned = newId();
      const nonOwnedView = newId();
      const otherUserId = newId();

      await t.db.insert(aclEntries).values([
        {
          id: newId(),
          principalType: PrincipalType.USER,
          principalId: userId,
          principalModel: PrincipalModel.USER,
          resourceType: ResourceType.AGENT,
          resourceId: soleOwnedA,
          permBits: PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
          tenantId: getInsertTenantId(),
        },
        {
          id: newId(),
          principalType: PrincipalType.USER,
          principalId: userId,
          principalModel: PrincipalModel.USER,
          resourceType: ResourceType.AGENT,
          resourceId: soleOwnedB,
          permBits: PermissionBits.DELETE | PermissionBits.SHARE,
          tenantId: getInsertTenantId(),
        },
        {
          id: newId(),
          principalType: PrincipalType.USER,
          principalId: userId,
          principalModel: PrincipalModel.USER,
          resourceType: ResourceType.AGENT,
          resourceId: sharedOwned,
          permBits: PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
          tenantId: getInsertTenantId(),
        },
        {
          id: newId(),
          principalType: PrincipalType.USER,
          principalId: otherUserId,
          principalModel: PrincipalModel.USER,
          resourceType: ResourceType.AGENT,
          resourceId: sharedOwned,
          permBits: PermissionBits.VIEW | PermissionBits.DELETE,
          tenantId: getInsertTenantId(),
        },
        {
          id: newId(),
          principalType: PrincipalType.USER,
          principalId: userId,
          principalModel: PrincipalModel.USER,
          resourceType: ResourceType.AGENT,
          resourceId: nonOwnedView,
          permBits: PermissionBits.VIEW | PermissionBits.EDIT,
          tenantId: getInsertTenantId(),
        },
      ]);

      const current = await methods.getSoleOwnedResourceIds(userId, ResourceType.AGENT);
      expect(sortedStrings(current)).toEqual([soleOwnedA, soleOwnedB].sort());
    });
  });
});
