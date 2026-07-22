import type { TRole, PermissionTypes, Permissions } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

/** Fetches a role's permission map (`GET /api/roles/:roleName`). */
export const getRole = (client: HttpClient, roleName: string): Promise<TRole> =>
  client.get<TRole>(routes.roleByName(roleName));

/** Whether a role grants a specific permission (e.g. BOOKMARKS.USE, SHARED_LINKS.CREATE). */
export const roleHasPermission = (
  role: TRole | undefined,
  type: PermissionTypes,
  permission: Permissions,
): boolean => {
  const group = role?.permissions?.[type] as Partial<Record<Permissions, boolean>> | undefined;
  return group?.[permission] === true;
};
