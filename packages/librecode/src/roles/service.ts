import type { TRole } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

/** Fetches a role's permission map (`GET /api/roles/:roleName`). */
export const getRole = (client: HttpClient, roleName: string): Promise<TRole> =>
  client.get<TRole>(routes.roleByName(roleName));
