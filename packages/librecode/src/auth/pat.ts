import type {
  TCreatePatRequest,
  TCreatePatResponse,
  TListPatsResponse,
  TPersonalAccessToken,
} from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

export const mintPat = (
  client: HttpClient,
  request: TCreatePatRequest,
): Promise<TCreatePatResponse> =>
  client.post<TCreatePatResponse, TCreatePatRequest>(routes.pat, request);

export const listPats = async (client: HttpClient): Promise<TPersonalAccessToken[]> => {
  const response = await client.get<TListPatsResponse>(routes.pat);
  return response.tokens;
};

export const revokeCurrentPat = (client: HttpClient): Promise<void> =>
  client.del<void>(routes.patCurrent);

export const revokePat = (client: HttpClient, id: string): Promise<void> =>
  client.del<void>(routes.patById(id));
