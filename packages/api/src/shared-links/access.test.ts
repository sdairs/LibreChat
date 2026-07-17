import mongoose from 'mongoose';
import { v7 as uuidv7 } from 'uuid';
import { sql } from 'drizzle-orm';
import {
  createMethods,
  setDbForTests,
  tenantStorage,
  getInsertTenantId,
} from '@librechat/data-schemas';
import {
  ResourceType,
  PrincipalType,
  PrincipalModel,
  AccessRoleIds,
  PermissionBits,
} from 'librechat-data-provider';
import { createTestDb, seedUser, truncateAllTables } from '@librechat/data-schemas/testing';
import type { Request, Response, NextFunction } from 'express';
import { AccessControlService } from '~/acl/accessControlService';
import { createSharedLinkAccessMiddleware } from './access';

// Mock only the logger; every other export (setDbForTests, createMethods, tenantStorage, …) stays
// real so the injected test DB and the method code share one module instance (p2-conventions §7).
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

const newId = (): string => uuidv7();
const injectTestDb = setDbForTests as (handle: unknown) => void;

let t: Awaited<ReturnType<typeof createTestDb>>;
let dbMethods: ReturnType<typeof createMethods>;
let aclService: AccessControlService;
let canAccessSharedLink: ReturnType<typeof createSharedLinkAccessMiddleware>;
let userId: string;

const mockGetUserPrincipals = jest.fn();

beforeAll(async () => {
  t = await createTestDb();
  injectTestDb(t.app);
  dbMethods = createMethods(mongoose);

  aclService = new AccessControlService(mongoose);
  const originalMethods = aclService['_dbMethods'];
  aclService['_dbMethods'] = {
    ...originalMethods,
    getUserPrincipals: mockGetUserPrincipals,
  };

  canAccessSharedLink = createSharedLinkAccessMiddleware({ mongoose, aclService });
});

afterAll(async () => {
  injectTestDb(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  await dbMethods.seedDefaultRoles();
  userId = await seedUser(t.db);
  mockGetUserPrincipals.mockReset();
  delete process.env.ALLOW_SHARED_LINKS_PUBLIC;
});

function createReq(overrides: Record<string, unknown> = {}): Request {
  return { params: {}, user: undefined, ...overrides } as unknown as Request;
}

function createRes(): Response & { _status: number; _json: unknown } {
  const res = {
    _status: 0,
    _json: null as unknown,
    status(code: number) {
      res._status = code;
      return res;
    },
    json(body: unknown) {
      res._json = body;
      return res;
    },
  };
  return res as unknown as Response & { _status: number; _json: unknown };
}

async function createTestLink(
  overrides: { conversationId?: string; expiredAt?: Date | null } = {},
): Promise<{ _id: string; shareId: string; conversationId: string }> {
  const id = newId();
  const shareId = `share-${newId()}`;
  const conversationId = overrides.conversationId ?? newId();
  const expiredAt = overrides.expiredAt ?? null;
  await t.db.execute(sql`
    INSERT INTO shared_links (id, share_id, conversation_id, user_id, message_ids, expired_at, tenant_id)
    VALUES (${id}, ${shareId}, ${conversationId}, ${userId}, '{}'::uuid[], ${expiredAt}, ${getInsertTenantId()})
  `);
  return { _id: id, shareId, conversationId };
}

async function grantPublicViewer(resourceId: string) {
  await aclService.grantPermission({
    principalType: PrincipalType.PUBLIC,
    principalId: null,
    resourceType: ResourceType.SHARED_LINK,
    resourceId,
    accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
    grantedBy: userId,
  });
}

async function grantUserViewer(resourceId: string, uid: string) {
  await aclService.grantPermission({
    principalType: PrincipalType.USER,
    principalId: uid,
    resourceType: ResourceType.SHARED_LINK,
    resourceId,
    accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
    grantedBy: userId,
  });
}

/**
 * Inserts a ROLE VIEW grant directly (bypassing the role-name lookup) into `acl_entries`,
 * under the caller's active tenant context so the entry is tenant-scoped on insert.
 */
async function grantRoleViewer(resourceId: string, role: string) {
  await t.db.execute(sql`
    INSERT INTO acl_entries
      (id, principal_type, principal_model, principal_id, resource_type, resource_id, perm_bits, granted_by, tenant_id)
    VALUES
      (${newId()}, ${PrincipalType.ROLE}, ${PrincipalModel.ROLE}, ${role}, ${ResourceType.SHARED_LINK},
       ${resourceId}, ${PermissionBits.VIEW}, ${userId}, ${getInsertTenantId()})
  `);
}

/** Mirrors getUserPrincipals: a ROLE principal is only added when a role is supplied. */
function mockPrincipalsWithRole(viewer: string) {
  mockGetUserPrincipals.mockImplementation(({ role }: { role?: string | null }) =>
    Promise.resolve([
      { principalType: PrincipalType.USER, principalId: viewer },
      ...(role ? [{ principalType: PrincipalType.ROLE, principalId: role }] : []),
    ]),
  );
}

describe('canAccessSharedLink', () => {
  describe('input validation', () => {
    test('returns 400 when shareId is missing', async () => {
      const req = createReq({ params: {} });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);
      expect(res._status).toBe(400);
      expect(next).not.toHaveBeenCalled();
    });

    test('returns 404 when share does not exist', async () => {
      const req = createReq({ params: { shareId: 'nonexistent' } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);
      expect(res._status).toBe(404);
      expect(next).not.toHaveBeenCalled();
    });

    test('returns 404 when share is expired but ACL still exists', async () => {
      const link = await createTestLink({ expiredAt: new Date('2020-01-01T00:00:00.000Z') });
      await grantPublicViewer(link._id);
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(res._status).toBe(404);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('public links', () => {
    test('calls next() for anonymous access when ALLOW_SHARED_LINKS_PUBLIC is true', async () => {
      const link = await createTestLink();
      await grantPublicViewer(link._id);
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id);
    });

    test('returns 401 for anonymous access when ALLOW_SHARED_LINKS_PUBLIC is not set', async () => {
      const link = await createTestLink();
      await grantPublicViewer(link._id);

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(res._status).toBe(401);
      expect(next).not.toHaveBeenCalled();
    });

    test('calls next() for authenticated access to public link even without ALLOW_SHARED_LINKS_PUBLIC', async () => {
      const link = await createTestLink();
      await grantPublicViewer(link._id);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: userId, _id: userId },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id);
    });
  });

  describe('private links', () => {
    test('returns 401 for unauthenticated user', async () => {
      const link = await createTestLink();

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(res._status).toBe(401);
      expect(next).not.toHaveBeenCalled();
    });

    test('returns 403 for authenticated user without ACL entry', async () => {
      const link = await createTestLink();
      const otherUser = newId();

      mockGetUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: otherUser },
      ]);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: otherUser, _id: otherUser, role: 'USER' },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(res._status).toBe(403);
      expect(next).not.toHaveBeenCalled();
    });

    test('calls next() for authenticated user with ACL entry', async () => {
      const link = await createTestLink();
      const viewer = newId();
      await grantUserViewer(link._id, viewer);

      mockGetUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: viewer },
      ]);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer, _id: viewer, role: 'USER' },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id);
    });
  });

  describe('cross-tenant lookup', () => {
    test('does not let a cross-tenant viewer role satisfy a ROLE ACL from another tenant', async () => {
      // Share owned by tenant-a, granted VIEW to role USER. A tenant-b viewer whose
      // own role is also USER must not inherit that grant: role principals are just
      // name strings, so the middleware suppresses the viewer's role for cross-tenant
      // views. getUserPrincipals is called with role: null, so no ROLE principal is
      // built and the tenant-a ROLE:USER grant never matches → 403.
      const link = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        const tenantLink = await createTestLink();
        await grantRoleViewer(tenantLink._id, 'USER');
        return tenantLink;
      });
      const viewer = newId();
      mockPrincipalsWithRole(viewer);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer, _id: viewer, role: 'USER', tenantId: 'tenant-b' },
      });
      const res = createRes();
      const next = jest.fn();
      await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
        canAccessSharedLink(req, res, next as unknown as NextFunction),
      );

      expect(next).not.toHaveBeenCalled();
      expect(res._status).toBe(403);
      expect(mockGetUserPrincipals).toHaveBeenCalledWith({
        userId: viewer,
        role: null,
      });
    });

    test('still honors a ROLE ACL for a same-tenant viewer with that role', async () => {
      // Same-tenant view: the viewer's role is trusted, so the tenant-a ROLE:USER
      // grant matches and access is allowed. Confirms the cross-tenant fix does not
      // break legitimate role-based sharing within a tenant.
      const link = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        const tenantLink = await createTestLink();
        await grantRoleViewer(tenantLink._id, 'USER');
        return tenantLink;
      });
      const viewer = newId();
      mockPrincipalsWithRole(viewer);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer, _id: viewer, role: 'USER', tenantId: 'tenant-a' },
      });
      const res = createRes();
      const next = jest.fn();
      await tenantStorage.run({ tenantId: 'tenant-a' }, () =>
        canAccessSharedLink(req, res, next as unknown as NextFunction),
      );

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id);
      expect(mockGetUserPrincipals).toHaveBeenCalledWith({
        userId: viewer,
        role: 'USER',
      });
    });

    test('honors a same-tenant ROLE grant when no ALS tenant context is set (cookie-auth file request)', async () => {
      // Share file routes (<img>/download) authenticate via optionalShareFileAuth,
      // which sets req.user from the refresh cookie but establishes no tenant ALS
      // context, so getTenantId() is undefined here. The comparison must use the
      // authenticated user's own tenantId, else a same-tenant viewer is wrongly denied
      // their ROLE grant. No tenantStorage.run wrapper mirrors the file route.
      const link = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        const tenantLink = await createTestLink();
        await grantRoleViewer(tenantLink._id, 'USER');
        return tenantLink;
      });
      const viewer = newId();
      mockPrincipalsWithRole(viewer);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer, _id: viewer, role: 'USER', tenantId: 'tenant-a' },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id);
      expect(mockGetUserPrincipals).toHaveBeenCalledWith({
        userId: viewer,
        role: 'USER',
      });
    });

    test('resolves a share owned by another tenant via system fallback, then enforces the ACL', async () => {
      // Share created under tenant-a; an authenticated viewer from tenant-b would
      // miss the tenant-scoped lookup and previously get a 404 before access could
      // be evaluated. The system fallback now resolves the share, and the ACL check
      // (run under the share's own tenant) denies the viewer who has no grant. A 403
      // rather than a 404 confirms the share was found cross-tenant but not authorized
      // — the fallback broadens the lookup, never the authorization.
      const link = await tenantStorage.run({ tenantId: 'tenant-a' }, () => createTestLink());
      const viewer = newId();
      mockGetUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: viewer },
      ]);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer, _id: viewer, role: 'USER' },
      });
      const res = createRes();
      const next = jest.fn();
      await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
        canAccessSharedLink(req, res, next as unknown as NextFunction),
      );

      expect(next).not.toHaveBeenCalled();
      expect(res._status).toBe(403);
      expect(res._status).not.toBe(404);
    });
  });
});
