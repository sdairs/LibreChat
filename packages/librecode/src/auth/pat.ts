import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

export interface PatMintRequest {
  name: string;
  expiresAt?: string;
}

export interface PatMintResult {
  id: string;
  name: string;
  token: string;
  keyPrefix: string;
  createdAt: string;
  expiresAt?: string;
}

export interface PatListItem {
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt?: string;
  expiresAt?: string;
  createdAt: string;
}

interface PatListResponse {
  tokens: PatListItem[];
}

export const mintPat = (client: HttpClient, request: PatMintRequest): Promise<PatMintResult> =>
  client.post<PatMintResult, PatMintRequest>(routes.pat, request);

export const listPats = async (client: HttpClient): Promise<PatListItem[]> => {
  const response = await client.get<PatListResponse>(routes.pat);
  return response.tokens;
};

export const revokeCurrentPat = (client: HttpClient): Promise<void> =>
  client.del<void>(routes.patCurrent);

export const revokePat = (client: HttpClient, id: string): Promise<void> =>
  client.del<void>(routes.patById(id));
