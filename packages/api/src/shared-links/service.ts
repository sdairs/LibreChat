import mongoose from 'mongoose';
import { createMethods, logger } from '@librechat/data-schemas';
import { PrincipalType, ResourceType, AccessRoleIds } from 'librechat-data-provider';
import type { Types, DeleteResult } from 'mongoose';
import type { AllMethods } from '@librechat/data-schemas';
import { AccessControlService } from '~/acl/accessControlService';

let _aclService: AccessControlService | null = null;
function getAclService(): AccessControlService {
  if (!_aclService) {
    _aclService = new AccessControlService(mongoose);
  }
  return _aclService;
}

let _methods: AllMethods | null = null;
function getMethods(): AllMethods {
  if (!_methods) {
    _methods = createMethods(mongoose);
  }
  return _methods;
}

export async function grantCreationPermissions(
  sharedLinkId: string | Types.ObjectId,
  userId: string,
  grantPublic: boolean = true,
  expiredAt?: Date | null,
): Promise<void> {
  const resourceId = sharedLinkId.toString();

  try {
    await getAclService().grantPermission({
      principalType: PrincipalType.USER,
      principalId: userId,
      resourceType: ResourceType.SHARED_LINK,
      resourceId,
      accessRoleId: AccessRoleIds.SHARED_LINK_OWNER,
      grantedBy: userId,
      expiredAt: expiredAt ?? undefined,
    });
  } catch (err) {
    logger.error('[grantCreationPermissions] OWNER grant failed, deleting SharedLink', {
      resourceId,
      error: err instanceof Error ? err.message : String(err),
    });
    await getMethods().deleteSharedLinkById(resourceId);
    throw err;
  }

  if (grantPublic) {
    try {
      await getAclService().grantPermission({
        principalType: PrincipalType.PUBLIC,
        principalId: null,
        resourceType: ResourceType.SHARED_LINK,
        resourceId,
        accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
        grantedBy: userId,
        expiredAt: expiredAt ?? undefined,
      });
    } catch (err) {
      logger.error('[grantCreationPermissions] PUBLIC VIEWER grant failed, cleaning up', {
        resourceId,
        error: err instanceof Error ? err.message : String(err),
      });
      await Promise.all([
        getMethods().deleteSharedLinkById(resourceId),
        getAclService().removeAllPermissions({
          resourceType: ResourceType.SHARED_LINK,
          resourceId,
        }),
      ]);
      throw err;
    }
  }
}

export async function ensureLinkPermissions(
  sharedLinkId: string | Types.ObjectId,
  userId: string,
): Promise<void> {
  const resourceId = sharedLinkId.toString();
  const share = await getMethods().getSharedLinkById(resourceId);

  if (!share) {
    return;
  }

  try {
    await getAclService().grantPermission({
      principalType: PrincipalType.USER,
      principalId: userId,
      resourceType: ResourceType.SHARED_LINK,
      resourceId,
      accessRoleId: AccessRoleIds.SHARED_LINK_OWNER,
      grantedBy: userId,
      expiredAt: share.expiredAt,
    });
  } catch (err) {
    logger.error('[ensureLinkPermissions] Failed to ensure OWNER AclEntry', {
      resourceId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function cleanupSharedLinkPermissions(
  resourceId: string | Types.ObjectId,
): Promise<DeleteResult> {
  return getAclService().removeAllPermissions({
    resourceType: ResourceType.SHARED_LINK,
    resourceId,
  });
}

export async function cleanupBulkSharedLinkPermissions(
  resourceIds: (string | Types.ObjectId)[],
): Promise<DeleteResult> {
  return getMethods().deleteAclEntries({
    resourceType: ResourceType.SHARED_LINK,
    resourceId: { $in: resourceIds.map((id) => id.toString()) },
  });
}

export async function updateSharedLinkPermissionsExpiration(
  resourceId: string | Types.ObjectId,
  expiredAt: Date | null,
): Promise<void> {
  await getMethods().setSharedLinkAclExpiration(resourceId.toString(), expiredAt);
}

export async function deleteSharedLinkWithCleanup(
  user: string,
  shareId: string,
): Promise<{ _id?: string; success: boolean; shareId: string; message: string } | null> {
  const result = await getMethods().deleteSharedLink(user, shareId);

  if (!result) {
    return null;
  }

  if (result._id) {
    cleanupSharedLinkPermissions(result._id).catch((err) => {
      logger.error('[deleteSharedLinkWithCleanup] ACL cleanup failed', {
        shareId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  return result;
}

export async function deleteConvoSharedLinksWithCleanup(
  user: string,
  conversationId: string,
): Promise<{ message: string; deletedCount: number }> {
  const { message, deletedCount, deletedIds } = await getMethods().deleteConvoSharedLink(
    user,
    conversationId,
  );

  if (deletedIds.length > 0) {
    cleanupBulkSharedLinkPermissions(deletedIds).catch((err) => {
      logger.error('[deleteConvoSharedLinksWithCleanup] ACL cleanup failed', {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  return { message, deletedCount };
}

export async function deleteAllSharedLinksWithCleanup(
  user: string,
): Promise<{ message: string; deletedCount: number }> {
  const { message, deletedCount, deletedIds } = await getMethods().deleteAllSharedLinks(user);

  if (deletedIds.length > 0) {
    cleanupBulkSharedLinkPermissions(deletedIds).catch((err) => {
      logger.error('[deleteAllSharedLinksWithCleanup] ACL cleanup failed', {
        user,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  return { message, deletedCount };
}
