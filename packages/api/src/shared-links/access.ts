import { ResourceType, PermissionBits } from 'librechat-data-provider';
import { createMethods, getTenantId, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { Request, Response, NextFunction } from 'express';
import type { IUser } from '@librechat/data-schemas';
import { AccessControlService } from '~/acl/accessControlService';
import { isEnabled } from '~/utils';

export interface SharedLinkAccessDeps {
  mongoose: typeof import('mongoose');
  aclService?: AccessControlService;
}

interface ResolvedShare {
  _id: string;
  tenantId: string;
}

export function createSharedLinkAccessMiddleware(deps: SharedLinkAccessDeps) {
  const { mongoose: mg } = deps;
  const aclService = deps.aclService ?? new AccessControlService(mg);
  const methods = createMethods(mg);

  async function hasPublicViewPermission(resourceId: string): Promise<boolean> {
    return aclService.hasPublicAccess({
      resourceType: ResourceType.SHARED_LINK,
      resourceId,
    });
  }

  return async function canAccessSharedLink(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { shareId } = req.params;
    if (!shareId || typeof shareId !== 'string') {
      res.status(400).json({ message: 'Missing shareId' });
      return;
    }

    const viewerTenantId = getTenantId();
    const findShare = (): Promise<ResolvedShare | null> => methods.getSharedLinkForAccess(shareId);
    // Resolve by the (globally unique, secret) shareId under the viewer's tenant
    // first, then fall back to a system-wide lookup so a share owned by another
    // tenant — e.g. a public link opened by an authenticated user from a
    // different tenant — still resolves. Access remains gated by the ACL check
    // below, which runs under the share's own tenant, so this only broadens the
    // lookup, never the authorization.
    let share = viewerTenantId ? await findShare() : await runAsSystem(findShare);
    if (!share && viewerTenantId) {
      share = await runAsSystem(findShare);
    }

    if (!share) {
      res.status(404).json({ message: 'Shared link not found' });
      return;
    }

    const resourceId = share._id;
    const user = req.user as IUser | undefined;

    const runWithTenant = async (fn: () => Promise<void>): Promise<void> => {
      if (share.tenantId) {
        return tenantStorage.run({ tenantId: share.tenantId }, fn);
      }
      return runAsSystem(fn);
    };

    await runWithTenant(async () => {
      const publicGranted = await hasPublicViewPermission(resourceId);

      if (publicGranted) {
        if (isEnabled(process.env.ALLOW_SHARED_LINKS_PUBLIC)) {
          (req as unknown as Record<string, unknown>).shareResourceId = resourceId;
          next();
          return;
        }

        if (!user) {
          res.status(401).json({ message: 'Authentication required' });
          return;
        }

        (req as unknown as Record<string, unknown>).shareResourceId = resourceId;
        next();
        return;
      }

      if (!user) {
        res.status(401).json({ message: 'Authentication required' });
        return;
      }

      const userId = user.id ?? user._id?.toString();
      if (!userId) {
        res.status(401).json({ message: 'Authentication required' });
        return;
      }

      const hasAccess = await aclService.checkPermission({
        userId,
        // Trust the viewer's role only for a same-tenant view, comparing the share
        // tenant to the user's own tenantId (the ALS context is absent on cookie-auth
        // file requests). null suppresses the ROLE principal for cross-tenant views.
        role: share.tenantId === user.tenantId ? user.role : null,
        resourceType: ResourceType.SHARED_LINK,
        resourceId,
        requiredPermission: PermissionBits.VIEW,
      });

      if (!hasAccess) {
        res.status(403).json({ message: 'You do not have permission to view this shared link' });
        return;
      }

      (req as unknown as Record<string, unknown>).shareResourceId = resourceId;
      next();
    });
  };
}
