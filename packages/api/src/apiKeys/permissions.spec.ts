import { Types } from 'mongoose';
import {
  ResourceType,
  PrincipalType,
  PermissionBits,
  AccessRoleIds,
} from 'librechat-data-provider';
import { tenantStorage } from '@librechat/data-schemas';

import type { EnricherDependencies, Principal, ResourceOwner } from './permissions';

import { enrichRemoteAgentPrincipals } from './permissions';

/**
 * Tests for `enrichRemoteAgentPrincipals`.
 *
 * The function is purely dependency-injected; we stub `findResourceOwnersWithUser` (the typed SQL
 * method that replaced the generic `aggregateAclEntries` pipeline). Two concerns are covered:
 *   (a) The method is queried for AGENT owners holding the SHARE bit.
 *   (b) Enrichment behavior on returned rows — non-null userInfo is mapped into a
 *       REMOTE_AGENT_OWNER principal and duplicates against the caller-supplied list are skipped.
 */
describe('enrichRemoteAgentPrincipals', () => {
  const resourceId = new Types.ObjectId().toString();
  const ownerUserId = new Types.ObjectId().toString();

  function makeUserInfo(
    id: string,
    overrides: Partial<ResourceOwner['userInfo']> = {},
  ): ResourceOwner['userInfo'] {
    return {
      _id: id,
      name: `user-${id.slice(-4)}`,
      email: `${id.slice(-4)}@test.local`,
      avatar: 'avatar.png',
      idOnTheSource: id,
      ...overrides,
    };
  }

  function makeDeps(owners: ResourceOwner[]): EnricherDependencies {
    return {
      findResourceOwnersWithUser: jest.fn().mockResolvedValue(owners),
      bulkWriteAclEntries: jest.fn(),
      findRoleByIdentifier: jest.fn(),
      logger: { error: jest.fn() },
    };
  }

  describe('owner query', () => {
    test('queries AGENT owners holding the SHARE bit for the resource', async () => {
      const findResourceOwnersWithUser = jest.fn().mockResolvedValue([]);
      const deps: EnricherDependencies = {
        findResourceOwnersWithUser,
        bulkWriteAclEntries: jest.fn(),
        findRoleByIdentifier: jest.fn(),
        logger: { error: jest.fn() },
      };

      await enrichRemoteAgentPrincipals(deps, resourceId, []);

      expect(findResourceOwnersWithUser).toHaveBeenCalledWith(
        ResourceType.AGENT,
        resourceId,
        PermissionBits.SHARE,
      );
    });
  });

  describe('enrichment behavior', () => {
    test('enriches a principal for each returned row with valid userInfo', async () => {
      const deps = makeDeps([{ principalId: ownerUserId, userInfo: makeUserInfo(ownerUserId) }]);

      const result = await enrichRemoteAgentPrincipals(deps, resourceId, []);

      expect(result.principals).toHaveLength(1);
      expect(result.principals[0].id).toBe(ownerUserId);
      expect(result.principals[0].accessRoleId).toBe(AccessRoleIds.REMOTE_AGENT_OWNER);
      expect(result.principals[0].isImplicit).toBe(true);
      expect(result.principals[0].source).toBe('local');
      expect(result.entriesToBackfill).toEqual([ownerUserId]);
    });

    test('skips rows whose userInfo lookup came back null', async () => {
      const deps = makeDeps([{ principalId: ownerUserId, userInfo: undefined }]);

      const result = await enrichRemoteAgentPrincipals(deps, resourceId, []);

      expect(result.principals).toHaveLength(0);
      expect(result.entriesToBackfill).toHaveLength(0);
    });

    test('skips joined userInfo outside the current request context', async () => {
      const deps = makeDeps([
        {
          principalId: ownerUserId,
          userInfo: makeUserInfo(ownerUserId, {
            tenantId: 'tenant-b',
            email: 'outside-user@example.com',
          }),
        },
      ]);

      const result = await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
        enrichRemoteAgentPrincipals(deps, resourceId, []),
      );

      expect(result.principals).toHaveLength(0);
      expect(result.entriesToBackfill).toHaveLength(0);
    });

    test('does not duplicate a principal already present in the input list', async () => {
      const existing: Principal = {
        type: PrincipalType.USER,
        id: ownerUserId,
        name: 'already-there',
        accessRoleId: AccessRoleIds.REMOTE_AGENT_OWNER,
      };
      const deps = makeDeps([{ principalId: ownerUserId, userInfo: makeUserInfo(ownerUserId) }]);

      const result = await enrichRemoteAgentPrincipals(deps, resourceId, [existing]);

      expect(result.principals).toHaveLength(1);
      expect(result.principals[0].name).toBe('already-there');
      expect(result.entriesToBackfill).toHaveLength(0);
    });

    test('prepends newly discovered owners to the supplied principals list', async () => {
      const stranger: Principal = {
        type: PrincipalType.USER,
        id: new Types.ObjectId().toString(),
        name: 'stranger',
        accessRoleId: 'other_role',
      };
      const deps = makeDeps([{ principalId: ownerUserId, userInfo: makeUserInfo(ownerUserId) }]);

      const result = await enrichRemoteAgentPrincipals(deps, resourceId, [stranger]);

      expect(result.principals).toHaveLength(2);
      expect(result.principals[0].id).toBe(ownerUserId);
      expect(result.principals[1].id).toBe(stranger.id);
    });
  });
});
