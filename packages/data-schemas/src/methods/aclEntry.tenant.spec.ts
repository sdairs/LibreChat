import mongoose from 'mongoose';
import { PrincipalType, PrincipalModel, PermissionBits } from 'librechat-data-provider';

import type { TestDb } from '~/testing';

import { runAsSystem, tenantStorage } from '~/config/tenantContext';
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

const TENANT_A = 'tenant-aaaaaaaaaaaaaaaaaaaa';
const TENANT_B = 'tenant-bbbbbbbbbbbbbbbbbbbb';
const RESOURCE_TYPE = 'agent';

let t: TestDb;
let methods: ReturnType<typeof createAclEntryMethods>;

function runAs<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  return tenantStorage.run({ tenantId }, fn);
}

/** Inserts an ACL row under the given tenant context so RLS stamps the row's `tenant_id`. */
async function seedAcl(
  tenantId: string,
  doc: Partial<typeof aclEntries.$inferInsert> & {
    principalType: string;
    resourceType: string;
    resourceId: string;
    permBits: number;
  },
): Promise<void> {
  await runAs(tenantId, async () => {
    await t.db.insert(aclEntries).values({ id: newId(), tenantId: getInsertTenantId(), ...doc });
  });
}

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

describe('AclEntry resource lookups are scoped to the active tenant (RLS)', () => {
  it('findAccessibleResources returns only the current-tenant resources', async () => {
    const principalId = newId();
    const resourceA = newId();
    const resourceB = newId();

    await seedAcl(TENANT_A, {
      principalType: PrincipalType.USER,
      principalModel: PrincipalModel.USER,
      principalId,
      resourceType: RESOURCE_TYPE,
      resourceId: resourceA,
      permBits: PermissionBits.VIEW,
    });
    await seedAcl(TENANT_B, {
      principalType: PrincipalType.USER,
      principalModel: PrincipalModel.USER,
      principalId,
      resourceType: RESOURCE_TYPE,
      resourceId: resourceB,
      permBits: PermissionBits.VIEW,
    });

    const principals = [{ principalType: PrincipalType.USER, principalId }];

    const aResources = await runAs(TENANT_A, () =>
      methods.findAccessibleResources(principals, RESOURCE_TYPE, PermissionBits.VIEW),
    );
    expect(aResources.map(String)).toEqual([resourceA]);

    const bResources = await runAs(TENANT_B, () =>
      methods.findAccessibleResources(principals, RESOURCE_TYPE, PermissionBits.VIEW),
    );
    expect(bResources.map(String)).toEqual([resourceB]);

    /** System context sees across tenants. */
    const allResources = await runAsSystem(() =>
      methods.findAccessibleResources(principals, RESOURCE_TYPE, PermissionBits.VIEW),
    );
    expect(allResources.map(String).sort()).toEqual([resourceA, resourceB].sort());
  });

  it('findPublicResourceIds returns only the current-tenant public resources', async () => {
    const publicA = newId();
    const publicB = newId();

    await seedAcl(TENANT_A, {
      principalType: PrincipalType.PUBLIC,
      resourceType: RESOURCE_TYPE,
      resourceId: publicA,
      permBits: PermissionBits.VIEW,
    });
    await seedAcl(TENANT_B, {
      principalType: PrincipalType.PUBLIC,
      resourceType: RESOURCE_TYPE,
      resourceId: publicB,
      permBits: PermissionBits.VIEW,
    });

    const aPublic = await runAs(TENANT_A, () =>
      methods.findPublicResourceIds(RESOURCE_TYPE, PermissionBits.VIEW),
    );
    expect(aPublic.map(String)).toEqual([publicA]);

    const bPublic = await runAs(TENANT_B, () =>
      methods.findPublicResourceIds(RESOURCE_TYPE, PermissionBits.VIEW),
    );
    expect(bPublic.map(String)).toEqual([publicB]);
  });

  it('getSoleOwnedResourceIds is scoped to the active tenant', async () => {
    const principalId = newId();
    const resourceA = newId();
    const resourceB = newId();
    const ownerBits = PermissionBits.VIEW | PermissionBits.DELETE;

    await seedAcl(TENANT_A, {
      principalType: PrincipalType.USER,
      principalModel: PrincipalModel.USER,
      principalId,
      resourceType: RESOURCE_TYPE,
      resourceId: resourceA,
      permBits: ownerBits,
    });
    await seedAcl(TENANT_B, {
      principalType: PrincipalType.USER,
      principalModel: PrincipalModel.USER,
      principalId,
      resourceType: RESOURCE_TYPE,
      resourceId: resourceB,
      permBits: ownerBits,
    });

    const aOwned = await runAs(TENANT_A, () =>
      methods.getSoleOwnedResourceIds(principalId, RESOURCE_TYPE),
    );
    expect(aOwned.map(String)).toEqual([resourceA]);
  });

  it('the raw (unwrapped) pool is fail-closed: sees no rows under the __NONE__ GUC default', async () => {
    await seedAcl(TENANT_A, {
      principalType: PrincipalType.PUBLIC,
      resourceType: RESOURCE_TYPE,
      resourceId: newId(),
      permBits: PermissionBits.VIEW,
    });

    const { rows } = await t.rawPool.query('SELECT count(*)::int AS n FROM acl_entries');
    expect(rows[0].n).toBe(0);
  });
});
