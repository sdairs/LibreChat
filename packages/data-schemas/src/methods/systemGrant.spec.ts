import mongoose from 'mongoose';
import { and, eq } from 'drizzle-orm';
import { PrincipalType, SystemRoles } from 'librechat-data-provider';

import type { SQL } from 'drizzle-orm';
import type { SystemCapability } from '~/types/admin';
import type { TestDb } from '~/testing';

import { SystemCapabilities, CapabilityImplications } from '~/admin/capabilities';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { createSystemGrantMethods } from './systemGrant';
import { runAsSystem } from '~/config/tenantContext';
import { newId, setDbForTests } from '~/db';
import { systemGrants } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let methods: ReturnType<typeof createSystemGrantMethods>;

type GrantRow = typeof systemGrants.$inferSelect;

/**
 * Runs an operation in a cross-tenant system context so RLS never hides or rejects rows written
 * with an explicit `tenantId`; the method's own SQL tenant-scope logic is what's under test here
 * (p2-conventions §8 — `runAsSystem` for cross-tenant).
 */
const asSystem = <T>(fn: () => Promise<T>): Promise<T> => runAsSystem(fn);

/** Reads matching `system_grants` rows directly (must be called inside {@link asSystem}). */
async function grantRows(cond?: SQL): Promise<GrantRow[]> {
  return t.db.select().from(systemGrants).where(cond);
}

const principalRows = (principalType: PrincipalType, principalId: string): Promise<GrantRow[]> =>
  grantRows(
    and(eq(systemGrants.principalType, principalType), eq(systemGrants.principalId, principalId)),
  );

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createSystemGrantMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('systemGrant methods', () => {
  describe('seedSystemGrants', () => {
    it('seeds every SystemCapabilities value for the ADMIN role', () =>
      asSystem(async () => {
        await methods.seedSystemGrants();

        const grants = await principalRows(PrincipalType.ROLE, SystemRoles.ADMIN);
        const expected = Object.values(SystemCapabilities).sort();
        const actual = grants.map((g) => g.capability).sort();
        expect(actual).toEqual(expected);
      }));

    it('is idempotent — duplicate calls produce no extra rows', () =>
      asSystem(async () => {
        await methods.seedSystemGrants();
        await methods.seedSystemGrants();
        await methods.seedSystemGrants();

        const grants = await principalRows(PrincipalType.ROLE, SystemRoles.ADMIN);
        expect(grants).toHaveLength(Object.values(SystemCapabilities).length);
      }));

    it('seeds platform-level grants (tenant_id = "")', () =>
      asSystem(async () => {
        await methods.seedSystemGrants();

        const grants = await principalRows(PrincipalType.ROLE, SystemRoles.ADMIN);
        expect(grants.every((g) => g.tenantId === '')).toBe(true);
      }));

    it('does not throw when called (try-catch protects startup)', () =>
      asSystem(async () => {
        await expect(methods.seedSystemGrants()).resolves.not.toThrow();
      }));
  });

  describe('grantCapability', () => {
    it('creates a grant and returns the document', () =>
      asSystem(async () => {
        const principalId = newId();
        const { grant: doc, created } = await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId,
          capability: SystemCapabilities.READ_USERS,
        });

        expect(doc).toBeTruthy();
        expect(created).toBe(true);
        expect(doc!.principalType).toBe(PrincipalType.USER);
        expect(doc!.capability).toBe(SystemCapabilities.READ_USERS);
        expect(doc!.grantedAt).toBeInstanceOf(Date);
      }));

    it('is idempotent — second call does not create a duplicate', () =>
      asSystem(async () => {
        const principalId = newId();
        const params = {
          principalType: PrincipalType.USER as const,
          principalId,
          capability: SystemCapabilities.READ_USERS as SystemCapability,
        };

        const first = await methods.grantCapability(params);
        const second = await methods.grantCapability(params);

        expect(first.created).toBe(true);
        expect(second.created).toBe(false);
        expect(second.grant).toBeTruthy();

        const rows = await principalRows(PrincipalType.USER, principalId);
        expect(rows).toHaveLength(1);
      }));

    it('stores grantedBy when provided', () =>
      asSystem(async () => {
        const principalId = newId();
        const grantedBy = await seedUser(t.db);

        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId,
          capability: SystemCapabilities.READ_CONFIGS,
          grantedBy,
        });

        const [grant] = await principalRows(PrincipalType.USER, principalId);
        expect(grant.grantedBy).toBe(grantedBy);
      }));

    it('stores tenant-scoped grants with tenant_id set', () =>
      asSystem(async () => {
        const principalId = newId();

        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId,
          capability: SystemCapabilities.READ_USAGE,
          tenantId: 'tenant-abc',
        });

        const [grant] = await principalRows(PrincipalType.USER, principalId);
        expect(grant.tenantId).toBe('tenant-abc');
      }));

    it('keeps ROLE principalId as its string value', () =>
      asSystem(async () => {
        const { grant: doc } = await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'CUSTOM_ROLE',
          capability: SystemCapabilities.READ_CONFIGS,
        });

        expect(doc).toBeTruthy();
        expect(doc!.principalId).toBe('CUSTOM_ROLE');
      }));

    it('allows the same capability for the same principal in different tenants', () =>
      asSystem(async () => {
        const principalId = newId();
        const params = {
          principalType: PrincipalType.USER as const,
          principalId,
          capability: SystemCapabilities.ACCESS_ADMIN as SystemCapability,
        };

        await methods.grantCapability({ ...params, tenantId: 'tenant-1' });
        await methods.grantCapability({ ...params, tenantId: 'tenant-2' });

        const rows = await principalRows(PrincipalType.USER, principalId);
        expect(rows).toHaveLength(2);
      }));

    it('returns the existing grant (created=false) when re-asserted concurrently', () =>
      asSystem(async () => {
        const principalId = newId();
        const params = {
          principalType: PrincipalType.USER as const,
          principalId,
          capability: SystemCapabilities.READ_USERS as SystemCapability,
        };

        const { grant: original } = await methods.grantCapability(params);
        const { grant: result, created } = await methods.grantCapability(params);

        expect(created).toBe(false);
        expect(result).toBeTruthy();
        expect(result!.capability).toBe(SystemCapabilities.READ_USERS);
        expect(result!._id).toEqual(original!._id);
      }));
  });

  describe('unique constraint (principalType + principalId + capability + tenant_id)', () => {
    it('rejects a duplicate platform-level grant at the DB level', () =>
      asSystem(async () => {
        const principalId = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId,
          capability: SystemCapabilities.ACCESS_ADMIN,
        });

        await expect(
          t.db.insert(systemGrants).values({
            principalType: PrincipalType.USER,
            principalId,
            capability: SystemCapabilities.ACCESS_ADMIN,
            tenantId: '',
          }),
        ).rejects.toThrow();
      }));

    it('lets platform and tenant-scoped grants coexist (different unique key values)', () =>
      asSystem(async () => {
        const principalId = newId();
        const base = {
          principalType: PrincipalType.USER as const,
          principalId,
          capability: SystemCapabilities.ACCESS_ADMIN as SystemCapability,
        };

        await methods.grantCapability(base);
        await methods.grantCapability({ ...base, tenantId: 'tenant-1' });

        const rows = await principalRows(PrincipalType.USER, principalId);
        expect(rows).toHaveLength(2);
      }));
  });

  describe('revokeCapability', () => {
    it('removes the grant', () =>
      asSystem(async () => {
        const principalId = newId();

        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId,
          capability: SystemCapabilities.READ_USERS,
        });

        const { deletedCount } = await methods.revokeCapability({
          principalType: PrincipalType.USER,
          principalId,
          capability: SystemCapabilities.READ_USERS,
        });

        expect(deletedCount).toBe(1);
        expect(await principalRows(PrincipalType.USER, principalId)).toHaveLength(0);
      }));

    it('is a no-op when the grant does not exist', () =>
      asSystem(async () => {
        const { deletedCount } = await methods.revokeCapability({
          principalType: PrincipalType.USER,
          principalId: newId(),
          capability: SystemCapabilities.MANAGE_USERS,
        });
        expect(deletedCount).toBe(0);
      }));

    it('only revokes the specified tenant grant', () =>
      asSystem(async () => {
        const principalId = newId();
        const params = {
          principalType: PrincipalType.USER as const,
          principalId,
          capability: SystemCapabilities.READ_CONFIGS as SystemCapability,
        };

        await methods.grantCapability({ ...params, tenantId: 'tenant-1' });
        await methods.grantCapability({ ...params, tenantId: 'tenant-2' });

        await methods.revokeCapability({ ...params, tenantId: 'tenant-1' });

        const remaining = await principalRows(PrincipalType.USER, principalId);
        expect(remaining).toHaveLength(1);
        expect(remaining[0].tenantId).toBe('tenant-2');
      }));
  });

  describe('hasCapabilityForPrincipals', () => {
    it('returns true when a role principal holds the capability', () =>
      asSystem(async () => {
        await methods.seedSystemGrants();

        const result = await methods.hasCapabilityForPrincipals({
          principals: [
            { principalType: PrincipalType.USER, principalId: newId() },
            { principalType: PrincipalType.ROLE, principalId: SystemRoles.ADMIN },
            { principalType: PrincipalType.PUBLIC },
          ],
          capability: SystemCapabilities.ACCESS_ADMIN,
        });
        expect(result).toBe(true);
      }));

    it('returns false when no principal has the capability', () =>
      asSystem(async () => {
        const result = await methods.hasCapabilityForPrincipals({
          principals: [
            { principalType: PrincipalType.USER, principalId: newId() },
            { principalType: PrincipalType.ROLE, principalId: SystemRoles.USER },
            { principalType: PrincipalType.PUBLIC },
          ],
          capability: SystemCapabilities.ACCESS_ADMIN,
        });
        expect(result).toBe(false);
      }));

    it('returns false for an empty principals array', () =>
      asSystem(async () => {
        const result = await methods.hasCapabilityForPrincipals({
          principals: [],
          capability: SystemCapabilities.ACCESS_ADMIN,
        });
        expect(result).toBe(false);
      }));

    it('returns false when only PUBLIC principals are present', () =>
      asSystem(async () => {
        const result = await methods.hasCapabilityForPrincipals({
          principals: [{ principalType: PrincipalType.PUBLIC }],
          capability: SystemCapabilities.ACCESS_ADMIN,
        });
        expect(result).toBe(false);
      }));

    it('matches user-level grants', () =>
      asSystem(async () => {
        const principalId = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId,
          capability: SystemCapabilities.READ_CONFIGS,
        });

        const result = await methods.hasCapabilityForPrincipals({
          principals: [
            { principalType: PrincipalType.USER, principalId },
            { principalType: PrincipalType.ROLE, principalId: SystemRoles.USER },
          ],
          capability: SystemCapabilities.READ_CONFIGS,
        });
        expect(result).toBe(true);
      }));

    it('matches group-level grants', () =>
      asSystem(async () => {
        const groupId = newId();
        await methods.grantCapability({
          principalType: PrincipalType.GROUP,
          principalId: groupId,
          capability: SystemCapabilities.READ_USAGE,
        });

        const result = await methods.hasCapabilityForPrincipals({
          principals: [
            { principalType: PrincipalType.USER, principalId: newId() },
            { principalType: PrincipalType.GROUP, principalId: groupId },
          ],
          capability: SystemCapabilities.READ_USAGE,
        });
        expect(result).toBe(true);
      }));

    describe('capability implications', () => {
      it.each(
        (
          Object.entries(CapabilityImplications) as [SystemCapability, SystemCapability[]][]
        ).flatMap(([broad, implied]) => implied.map((imp) => [broad, imp] as const)),
      )('%s implies %s', (broadCap, impliedCap) =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: broadCap,
          });

          const result = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: impliedCap,
          });
          expect(result).toBe(true);
        }),
      );

      it.each(
        (
          Object.entries(CapabilityImplications) as [SystemCapability, SystemCapability[]][]
        ).flatMap(([broad, implied]) => implied.map((imp) => [imp, broad] as const)),
      )('%s does NOT imply %s (reverse)', (narrowCap, broadCap) =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: narrowCap,
          });

          const result = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: broadCap,
          });
          expect(result).toBe(false);
        }),
      );
    });

    describe('hierarchical config capabilities', () => {
      it('manage:configs satisfies manage:configs:<section>', () =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: SystemCapabilities.MANAGE_CONFIGS,
          });

          const result = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: 'manage:configs:endpoints' as SystemCapability,
          });
          expect(result).toBe(true);
        }));

      it('manage:configs satisfies read:configs:<section> transitively', () =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: SystemCapabilities.MANAGE_CONFIGS,
          });

          const result = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: 'read:configs:endpoints' as SystemCapability,
          });
          expect(result).toBe(true);
        }));

      it('read:configs satisfies read:configs:<section> but NOT manage:configs:<section>', () =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: SystemCapabilities.READ_CONFIGS,
          });

          const readResult = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: 'read:configs:endpoints' as SystemCapability,
          });
          expect(readResult).toBe(true);

          const manageResult = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: 'manage:configs:endpoints' as SystemCapability,
          });
          expect(manageResult).toBe(false);
        }));

      it('assign:configs satisfies assign:configs:<target>', () =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: SystemCapabilities.ASSIGN_CONFIGS,
          });

          const result = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: 'assign:configs:user' as SystemCapability,
          });
          expect(result).toBe(true);
        }));
    });

    describe('tenant scoping', () => {
      it('tenant-scoped grant does not match platform-level query', () =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: SystemCapabilities.READ_CONFIGS,
            tenantId: 'tenant-1',
          });

          const result = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: SystemCapabilities.READ_CONFIGS,
          });
          expect(result).toBe(false);
        }));

      it('platform-level grant satisfies tenant-scoped query', () =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: SystemCapabilities.READ_CONFIGS,
          });

          const result = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: SystemCapabilities.READ_CONFIGS,
            tenantId: 'tenant-1',
          });
          expect(result).toBe(true);
        }));

      it('tenant-scoped grant matches same-tenant query', () =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: SystemCapabilities.READ_CONFIGS,
            tenantId: 'tenant-1',
          });

          const result = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: SystemCapabilities.READ_CONFIGS,
            tenantId: 'tenant-1',
          });
          expect(result).toBe(true);
        }));

      it('tenant-scoped grant does not match a different tenant', () =>
        asSystem(async () => {
          const principalId = newId();
          await methods.grantCapability({
            principalType: PrincipalType.USER,
            principalId,
            capability: SystemCapabilities.READ_CONFIGS,
            tenantId: 'tenant-1',
          });

          const result = await methods.hasCapabilityForPrincipals({
            principals: [{ principalType: PrincipalType.USER, principalId }],
            capability: SystemCapabilities.READ_CONFIGS,
            tenantId: 'tenant-2',
          });
          expect(result).toBe(false);
        }));
    });
  });

  describe('getCapabilitiesForPrincipal', () => {
    it('lists all capabilities for the ADMIN role after seeding', () =>
      asSystem(async () => {
        await methods.seedSystemGrants();

        const grants = await methods.getCapabilitiesForPrincipal({
          principalType: PrincipalType.ROLE,
          principalId: SystemRoles.ADMIN,
        });

        expect(grants).toHaveLength(Object.values(SystemCapabilities).length);
        const caps = grants.map((g) => g.capability).sort();
        expect(caps).toEqual(Object.values(SystemCapabilities).sort());
      }));

    it('returns empty array when principal has no grants', () =>
      asSystem(async () => {
        const grants = await methods.getCapabilitiesForPrincipal({
          principalType: PrincipalType.ROLE,
          principalId: SystemRoles.USER,
        });
        expect(grants).toHaveLength(0);
      }));

    it('only returns grants for the specified tenant', () =>
      asSystem(async () => {
        const principalId = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId,
          capability: SystemCapabilities.READ_CONFIGS,
          tenantId: 'tenant-1',
        });
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId,
          capability: SystemCapabilities.READ_USAGE,
          tenantId: 'tenant-2',
        });

        const grants = await methods.getCapabilitiesForPrincipal({
          principalType: PrincipalType.USER,
          principalId,
          tenantId: 'tenant-1',
        });
        expect(grants).toHaveLength(1);
        expect(grants[0].capability).toBe(SystemCapabilities.READ_CONFIGS);
      }));

    it('includes platform-level grants when called with a tenantId', () =>
      asSystem(async () => {
        await methods.seedSystemGrants();

        const grants = await methods.getCapabilitiesForPrincipal({
          principalType: PrincipalType.ROLE,
          principalId: SystemRoles.ADMIN,
          tenantId: 'acme',
        });

        expect(grants.some((g) => g.capability === SystemCapabilities.ACCESS_ADMIN)).toBe(true);
        expect(grants).toHaveLength(Object.values(SystemCapabilities).length);
      }));
  });

  describe('deleteGrantsForPrincipal', () => {
    it('deletes all grants for a principal and returns them', () =>
      asSystem(async () => {
        const groupId = newId();
        await methods.grantCapability({
          principalType: PrincipalType.GROUP,
          principalId: groupId,
          capability: SystemCapabilities.READ_USERS,
        });
        await methods.grantCapability({
          principalType: PrincipalType.GROUP,
          principalId: groupId,
          capability: SystemCapabilities.READ_CONFIGS,
        });

        const removed = await methods.deleteGrantsForPrincipal(PrincipalType.GROUP, groupId);
        expect(removed).toHaveLength(2);
        expect(await principalRows(PrincipalType.GROUP, groupId)).toHaveLength(0);
      }));

    it('is a no-op for a principal with no grants', () =>
      asSystem(async () => {
        const removed = await methods.deleteGrantsForPrincipal(PrincipalType.GROUP, newId());
        expect(removed).toHaveLength(0);
      }));

    it('does not affect other principals', () =>
      asSystem(async () => {
        const groupA = newId();
        const groupB = newId();
        await methods.grantCapability({
          principalType: PrincipalType.GROUP,
          principalId: groupA,
          capability: SystemCapabilities.READ_USERS,
        });
        await methods.grantCapability({
          principalType: PrincipalType.GROUP,
          principalId: groupB,
          capability: SystemCapabilities.READ_USERS,
        });

        await methods.deleteGrantsForPrincipal(PrincipalType.GROUP, groupA);

        expect(await principalRows(PrincipalType.GROUP, groupA)).toHaveLength(0);
        expect(await principalRows(PrincipalType.GROUP, groupB)).toHaveLength(1);
      }));

    it('with tenantId deletes only tenant-scoped grants, not platform-level grants', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_USERS,
        });
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_CONFIGS,
          tenantId: 'tenant-1',
        });
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_GROUPS,
          tenantId: 'tenant-2',
        });

        await methods.deleteGrantsForPrincipal(PrincipalType.ROLE, 'editor', {
          tenantId: 'tenant-1',
        });

        const remaining = await principalRows(PrincipalType.ROLE, 'editor');
        const caps = remaining.map((g) => g.capability).sort();
        expect(caps).toEqual([SystemCapabilities.READ_GROUPS, SystemCapabilities.READ_USERS]);
      }));

    it('without tenantId deletes all grants across all tenants', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'temp-role',
          capability: SystemCapabilities.READ_USERS,
        });
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'temp-role',
          capability: SystemCapabilities.READ_CONFIGS,
          tenantId: 'tenant-a',
        });

        await methods.deleteGrantsForPrincipal(PrincipalType.ROLE, 'temp-role');

        expect(await principalRows(PrincipalType.ROLE, 'temp-role')).toHaveLength(0);
      }));
  });

  describe('listGrants', () => {
    const groupId = newId();
    const seed = () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.ACCESS_ADMIN,
        });
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_USERS,
        });
        await methods.grantCapability({
          principalType: PrincipalType.GROUP,
          principalId: groupId,
          capability: SystemCapabilities.READ_CONFIGS,
        });
      });

    beforeEach(seed);

    it('returns all platform-level grants when called without options', () =>
      asSystem(async () => {
        const grants = await methods.listGrants();
        expect(grants).toHaveLength(3);
      }));

    it('respects the limit parameter', () =>
      asSystem(async () => {
        const grants = await methods.listGrants({ limit: 2 });
        expect(grants).toHaveLength(2);
      }));

    it('respects the offset parameter', () =>
      asSystem(async () => {
        const all = await methods.listGrants();
        const page2 = await methods.listGrants({ offset: 2, limit: 10 });
        expect(page2).toHaveLength(1);
        expect(page2[0].capability).toBe(all[2].capability);
      }));

    it('filters by principalTypes', () =>
      asSystem(async () => {
        const grants = await methods.listGrants({ principalTypes: [PrincipalType.ROLE] });
        expect(grants).toHaveLength(2);
        for (const g of grants) {
          expect(g.principalType).toBe(PrincipalType.ROLE);
        }
      }));

    it('returns empty array for principalTypes with no grants', () =>
      asSystem(async () => {
        const grants = await methods.listGrants({ principalTypes: [PrincipalType.USER] });
        expect(grants).toHaveLength(0);
      }));

    it('excludes tenant-scoped grants when no tenantId provided', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.MANAGE_USERS,
          tenantId: 'tenant-1',
        });

        const grants = await methods.listGrants();
        expect(grants.every((g) => g.tenantId === '')).toBe(true);
      }));

    it('includes tenant and platform grants when tenantId provided', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.MANAGE_USERS,
          tenantId: 'tenant-1',
        });

        const grants = await methods.listGrants({ tenantId: 'tenant-1' });
        expect(grants).toHaveLength(4);
      }));

    it('sorts by principalType then capability', () =>
      asSystem(async () => {
        const grants = await methods.listGrants();
        for (let i = 1; i < grants.length; i++) {
          const prev = `${grants[i - 1].principalType}:${grants[i - 1].capability}`;
          const curr = `${grants[i].principalType}:${grants[i].capability}`;
          expect(prev <= curr).toBe(true);
        }
      }));
  });

  describe('countGrants', () => {
    it('returns the total count matching the filter', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.ACCESS_ADMIN,
        });
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_USERS,
        });
        await methods.grantCapability({
          principalType: PrincipalType.GROUP,
          principalId: newId(),
          capability: SystemCapabilities.READ_CONFIGS,
        });

        expect(await methods.countGrants()).toBe(3);
      }));

    it('filters by principalTypes', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.ACCESS_ADMIN,
        });
        await methods.grantCapability({
          principalType: PrincipalType.GROUP,
          principalId: newId(),
          capability: SystemCapabilities.READ_CONFIGS,
        });

        expect(await methods.countGrants({ principalTypes: [PrincipalType.ROLE] })).toBe(1);
      }));

    it('returns 0 when no grants match', () =>
      asSystem(async () => {
        expect(await methods.countGrants()).toBe(0);
      }));
  });

  describe('getCapabilitiesForPrincipals', () => {
    it('returns grants across multiple principals in a single query', () =>
      asSystem(async () => {
        const userId = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId: userId,
          capability: SystemCapabilities.READ_USERS,
        });
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'editor',
          capability: SystemCapabilities.READ_ROLES,
        });

        const grants = await methods.getCapabilitiesForPrincipals({
          principals: [
            { principalType: PrincipalType.USER, principalId: userId },
            { principalType: PrincipalType.ROLE, principalId: 'editor' },
          ],
        });

        expect(grants).toHaveLength(2);
        const caps = grants.map((g) => g.capability).sort();
        expect(caps).toEqual([SystemCapabilities.READ_ROLES, SystemCapabilities.READ_USERS]);
      }));

    it('returns empty array for an empty principals list', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.ACCESS_ADMIN,
        });

        const grants = await methods.getCapabilitiesForPrincipals({ principals: [] });
        expect(grants).toEqual([]);
      }));

    it('returns only matching principals, not all grants', () =>
      asSystem(async () => {
        const userId = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId: userId,
          capability: SystemCapabilities.READ_USERS,
        });
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'unrelated',
          capability: SystemCapabilities.MANAGE_ROLES,
        });

        const grants = await methods.getCapabilitiesForPrincipals({
          principals: [{ principalType: PrincipalType.USER, principalId: userId }],
        });

        expect(grants).toHaveLength(1);
        expect(grants[0].capability).toBe(SystemCapabilities.READ_USERS);
      }));

    it('excludes tenant-scoped grants when no tenantId provided', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.ACCESS_ADMIN,
        });
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.MANAGE_USERS,
          tenantId: 'tenant-1',
        });

        const grants = await methods.getCapabilitiesForPrincipals({
          principals: [{ principalType: PrincipalType.ROLE, principalId: 'admin' }],
        });

        expect(grants).toHaveLength(1);
        expect(grants[0].capability).toBe(SystemCapabilities.ACCESS_ADMIN);
      }));

    it('includes both platform and tenant grants when tenantId provided', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.ACCESS_ADMIN,
        });
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.MANAGE_USERS,
          tenantId: 'tenant-1',
        });

        const grants = await methods.getCapabilitiesForPrincipals({
          principals: [{ principalType: PrincipalType.ROLE, principalId: 'admin' }],
          tenantId: 'tenant-1',
        });

        expect(grants).toHaveLength(2);
      }));

    it('filters out PUBLIC principals before querying', () =>
      asSystem(async () => {
        const userId = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId: userId,
          capability: SystemCapabilities.READ_USERS,
        });

        const grants = await methods.getCapabilitiesForPrincipals({
          principals: [
            { principalType: PrincipalType.PUBLIC, principalId: '' },
            { principalType: PrincipalType.USER, principalId: userId },
          ],
        });

        expect(grants).toHaveLength(1);
        expect(grants[0].capability).toBe(SystemCapabilities.READ_USERS);
      }));

    it('returns empty array when all principals are PUBLIC', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.ACCESS_ADMIN,
        });

        const grants = await methods.getCapabilitiesForPrincipals({
          principals: [{ principalType: PrincipalType.PUBLIC, principalId: '' }],
        });

        expect(grants).toEqual([]);
      }));
  });

  describe('getHeldCapabilities', () => {
    it('returns the subset of capabilities the principals hold', () =>
      asSystem(async () => {
        const userId = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId: userId,
          capability: SystemCapabilities.READ_ROLES,
        });

        const held = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.USER, principalId: userId }],
          capabilities: [SystemCapabilities.READ_ROLES, SystemCapabilities.READ_GROUPS],
        });

        expect(held).toEqual(new Set([SystemCapabilities.READ_ROLES]));
      }));

    it('returns empty set when no capabilities match', () =>
      asSystem(async () => {
        const held = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.USER, principalId: newId() }],
          capabilities: [SystemCapabilities.MANAGE_ROLES],
        });

        expect(held.size).toBe(0);
      }));

    it('returns empty set for empty principals', () =>
      asSystem(async () => {
        const held = await methods.getHeldCapabilities({
          principals: [],
          capabilities: [SystemCapabilities.READ_ROLES],
        });

        expect(held.size).toBe(0);
      }));

    it('returns empty set for empty capabilities', () =>
      asSystem(async () => {
        const held = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.USER, principalId: newId() }],
          capabilities: [],
        });

        expect(held.size).toBe(0);
      }));

    it('resolves implied capabilities via the reverse implication map', () =>
      asSystem(async () => {
        const implUser = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId: implUser,
          capability: SystemCapabilities.MANAGE_ROLES,
        });

        const held = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.USER, principalId: implUser }],
          capabilities: [SystemCapabilities.READ_ROLES, SystemCapabilities.MANAGE_GROUPS],
        });

        expect(held).toEqual(new Set([SystemCapabilities.READ_ROLES]));
      }));

    it('excludes principals with undefined principalId', () =>
      asSystem(async () => {
        await methods.grantCapability({
          principalType: PrincipalType.ROLE,
          principalId: 'admin',
          capability: SystemCapabilities.READ_ROLES,
        });

        const held = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.ROLE }],
          capabilities: [SystemCapabilities.READ_ROLES],
        });

        expect(held.size).toBe(0);
      }));

    it('filters out PUBLIC principals', () =>
      asSystem(async () => {
        const held = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.PUBLIC, principalId: '' }],
          capabilities: [SystemCapabilities.READ_ROLES],
        });

        expect(held.size).toBe(0);
      }));

    it('respects tenant scoping', () =>
      asSystem(async () => {
        const tenantUser = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId: tenantUser,
          capability: SystemCapabilities.READ_ROLES,
          tenantId: 'tenant-a',
        });

        const held = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.USER, principalId: tenantUser }],
          capabilities: [SystemCapabilities.READ_ROLES],
          tenantId: 'tenant-a',
        });
        expect(held).toEqual(new Set([SystemCapabilities.READ_ROLES]));

        const heldOther = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.USER, principalId: tenantUser }],
          capabilities: [SystemCapabilities.READ_ROLES],
          tenantId: 'tenant-b',
        });
        expect(heldOther.size).toBe(0);

        const heldNoTenant = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.USER, principalId: tenantUser }],
          capabilities: [SystemCapabilities.READ_ROLES],
        });
        expect(heldNoTenant.size).toBe(0);
      }));

    it('resolves an extended capability when the principal holds the parent base capability', () =>
      asSystem(async () => {
        const extUser = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId: extUser,
          capability: SystemCapabilities.MANAGE_CONFIGS,
        });

        const held = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.USER, principalId: extUser }],
          capabilities: ['manage:configs:endpoints' as SystemCapability],
        });

        expect(held).toEqual(new Set(['manage:configs:endpoints']));
      }));

    it('does not resolve an extended capability from a different verb parent', () =>
      asSystem(async () => {
        const readOnlyUser = newId();
        await methods.grantCapability({
          principalType: PrincipalType.USER,
          principalId: readOnlyUser,
          capability: SystemCapabilities.READ_CONFIGS,
        });

        const held = await methods.getHeldCapabilities({
          principals: [{ principalType: PrincipalType.USER, principalId: readOnlyUser }],
          capabilities: ['manage:configs:endpoints' as SystemCapability],
        });

        expect(held.size).toBe(0);
      }));
  });
});
