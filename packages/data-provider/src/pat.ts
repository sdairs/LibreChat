/** Personal access token prefix (LibreChat Personal). Distinct from `sk-` keys and `eyJ` JWTs. */
export const PAT_PREFIX = 'lcp_';

const BEARER_SCHEME = 'bearer';
const BEARER_TOKEN_PATTERN = /(\S+)\s+(\S+)/;

/**
 * Extracts the token from an `Authorization: Bearer <token>` header, matching the auth scheme
 * case-insensitively per RFC 7235 (mirrors passport-jwt's `fromAuthHeaderAsBearerToken`).
 */
export function extractBearerToken(authHeader?: string | null): string | null {
  if (!authHeader) {
    return null;
  }
  const match = authHeader.match(BEARER_TOKEN_PATTERN);
  if (!match || match[1].toLowerCase() !== BEARER_SCHEME) {
    return null;
  }
  return match[2];
}

/**
 * True when the Authorization header carries a personal access token. The `Bearer` scheme is
 * matched case-insensitively; the `lcp_` token prefix itself stays exact.
 */
export function isPatBearer(authHeader?: string | null): boolean {
  const token = extractBearerToken(authHeader);
  return token != null && token.startsWith(PAT_PREFIX);
}

/** Wire representation of a personal access token (dates serialized as ISO strings). */
export type TPersonalAccessToken = {
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt?: string;
  expiresAt?: string;
  createdAt: string;
};

/** Request body for minting a personal access token. */
export type TCreatePatRequest = {
  name: string;
  expiresAt?: string;
};

/** Mint response — the only place the full `token` is ever returned. */
export type TCreatePatResponse = {
  id: string;
  name: string;
  token: string;
  keyPrefix: string;
  createdAt: string;
  expiresAt?: string;
};

/** Response body for listing a user's personal access tokens. */
export type TListPatsResponse = {
  tokens: TPersonalAccessToken[];
};
