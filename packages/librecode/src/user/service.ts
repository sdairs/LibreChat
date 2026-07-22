import type { TUser } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

export const getCurrentUser = (client: HttpClient): Promise<TUser> =>
  client.get<TUser>(routes.user);
