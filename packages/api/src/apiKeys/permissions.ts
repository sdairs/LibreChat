import {
  ResourceType,
  PrincipalType,
  PermissionBits,
  AccessRoleIds,
} from 'librechat-data-provider';
import { SYSTEM_TENANT_ID, getTenantId } from '@librechat/data-schemas';

/** Bulk ACL write op shape accepted by the DAL `bulkWriteAclEntries` method. */
interface AclBulkWriteOp {
  updateOne: {
    filter: Record<string, unknown>;
    update: Record<string, unknown>;
    upsert?: boolean;
  };
}

export interface Principal {
  type: string;
  id: string;
  name: string;
  email?: string;
  avatar?: string;
  source?: string;
  idOnTheSource?: string;
  accessRoleId: string;
  isImplicit?: boolean;
}

/** Joined user record returned alongside a resource-owner principal. */
export interface ResourceOwnerUserInfo {
  _id: string;
  name?: string;
  username?: string;
  email?: string;
  avatar?: string;
  idOnTheSource?: string;
  tenantId?: string;
}

/** A USER principal owning (holding the queried bit on) a resource, with its joined user info. */
export interface ResourceOwner {
  principalId: string;
  userInfo?: ResourceOwnerUserInfo;
}

export interface EnricherDependencies {
  findResourceOwnersWithUser: (
    resourceType: string,
    resourceId: string,
    requiredPermBit: number,
  ) => Promise<ResourceOwner[]>;
  bulkWriteAclEntries: (
    ops: AclBulkWriteOp[],
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  findRoleByIdentifier: (accessRoleId: string) => Promise<{ _id: string; permBits: number } | null>;
  logger: { error: (msg: string, ...args: unknown[]) => void };
}

export interface EnrichResult {
  principals: Principal[];
  entriesToBackfill: string[];
}

function matchesCurrentTenant(principal: { tenantId?: string }, tenantId?: string): boolean {
  if (!tenantId || tenantId === SYSTEM_TENANT_ID) {
    return true;
  }
  return principal.tenantId === tenantId;
}

/** Enriches REMOTE_AGENT principals with implicit AGENT owners (SHARE-bit holders). */
export async function enrichRemoteAgentPrincipals(
  deps: EnricherDependencies,
  resourceId: string,
  principals: Principal[],
): Promise<EnrichResult> {
  const tenantId = getTenantId();

  /**
   * The SHARE-bit filter and user join live in the DAL method (Cosmos-incompatible bitwise
   * operators were removed; the SQL port expands SHARE into an `IN` list, apiKeys/permissions).
   */
  const agentOwnerEntries = await deps.findResourceOwnersWithUser(
    ResourceType.AGENT,
    resourceId,
    PermissionBits.SHARE,
  );

  const enrichedPrincipals = [...principals];
  const entriesToBackfill: string[] = [];

  for (const entry of agentOwnerEntries) {
    const userInfo = entry.userInfo;
    if (!userInfo) {
      continue;
    }
    if (!matchesCurrentTenant(userInfo, tenantId)) {
      continue;
    }

    const principalId = entry.principalId;
    const alreadyIncluded = enrichedPrincipals.some(
      (p) => p.type === PrincipalType.USER && p.id === principalId,
    );

    if (!alreadyIncluded) {
      enrichedPrincipals.unshift({
        type: PrincipalType.USER,
        id: userInfo._id,
        name: (userInfo.name || userInfo.username) as string,
        email: userInfo.email,
        avatar: userInfo.avatar,
        source: 'local',
        idOnTheSource: userInfo.idOnTheSource || userInfo._id,
        accessRoleId: AccessRoleIds.REMOTE_AGENT_OWNER,
        isImplicit: true,
      });

      entriesToBackfill.push(principalId);
    }
  }

  return { principals: enrichedPrincipals, entriesToBackfill };
}

/** Backfills REMOTE_AGENT ACL entries for AGENT owners (fire-and-forget) */
export function backfillRemoteAgentPermissions(
  deps: EnricherDependencies,
  resourceId: string,
  entriesToBackfill: string[],
): void {
  if (entriesToBackfill.length === 0) {
    return;
  }

  const { logger } = deps;

  deps
    .findRoleByIdentifier(AccessRoleIds.REMOTE_AGENT_OWNER)
    .then((role) => {
      if (!role) {
        logger.error('[backfillRemoteAgentPermissions] REMOTE_AGENT_OWNER role not found');
        return;
      }

      const bulkOps = entriesToBackfill.map((principalId) => ({
        updateOne: {
          filter: {
            principalType: PrincipalType.USER,
            principalId,
            resourceType: ResourceType.REMOTE_AGENT,
            resourceId,
          },
          update: {
            $setOnInsert: {
              principalType: PrincipalType.USER,
              principalId,
              principalModel: 'User',
              resourceType: ResourceType.REMOTE_AGENT,
              resourceId,
              permBits: role.permBits,
              roleId: role._id,
              grantedBy: principalId,
              grantedAt: new Date(),
            },
          },
          upsert: true,
        },
      }));

      return deps.bulkWriteAclEntries(bulkOps as AclBulkWriteOp[], { ordered: false });
    })
    .catch((err: unknown) => {
      logger.error('[backfillRemoteAgentPermissions] Failed to backfill:', err);
    });
}
