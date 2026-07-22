import type { SharedLinksResponse, SharedLinksListParams } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

export interface ShareLinkResponse {
  _id?: string;
  shareId: string;
  conversationId?: string;
  targetMessageId?: string;
}

export interface ShareLinkGetResponse {
  _id?: string;
  success: boolean;
  shareId: string | null;
  targetMessageId?: string;
  snapshotFiles?: boolean;
  conversationId?: string;
}

export interface DeleteShareResponse {
  success: boolean;
  shareId: string;
  message: string;
}

export interface CreateShareBody {
  targetMessageId?: string;
  snapshotFiles?: boolean;
}

/** POST /api/share/:conversationId — create a share link (200). Public per role SHARE_PUBLIC at create. */
export const createShareLink = (
  client: HttpClient,
  conversationId: string,
  body: CreateShareBody = {},
): Promise<ShareLinkResponse> =>
  client.post<ShareLinkResponse, CreateShareBody>(routes.shareByConvo(conversationId), body);

/** GET /api/share/link/:conversationId — the convo's own link, or `{shareId:null, success:false}`. */
export const getShareLink = (
  client: HttpClient,
  conversationId: string,
): Promise<ShareLinkGetResponse> =>
  client.get<ShareLinkGetResponse>(routes.shareLinkForConvo(conversationId));

/** GET /api/share — the user's links (cursor is an ISO date; `pageSize`, not `limit`). */
export const listShareLinks = (
  client: HttpClient,
  params: Partial<SharedLinksListParams> = {},
): Promise<SharedLinksResponse> => {
  const search = new URLSearchParams();
  search.set('pageSize', String(params.pageSize ?? 10));
  search.set('sortBy', params.sortBy ?? 'createdAt');
  search.set('sortDirection', params.sortDirection ?? 'desc');
  if (params.search) {
    search.set('search', params.search);
  }
  if (params.cursor) {
    search.set('cursor', params.cursor);
  }
  return client.get<SharedLinksResponse>(`${routes.share}?${search.toString()}`);
};

/** PATCH /api/share/:shareId — ROTATES the shareId (old URL dies) and refreshes the snapshot. */
export const updateShareLink = (
  client: HttpClient,
  shareId: string,
  body: CreateShareBody = {},
): Promise<ShareLinkResponse> =>
  client.patch<ShareLinkResponse, CreateShareBody>(routes.shareById(shareId), body);

/** DELETE /api/share/:shareId — 200 `{success}` or 404. */
export const deleteShareLink = (
  client: HttpClient,
  shareId: string,
): Promise<DeleteShareResponse> => client.del<DeleteShareResponse>(routes.shareById(shareId));

/** The public SPA URL for a share link (web parity): `<origin>/share/<shareId>`. */
export const shareUrl = (baseURL: string, shareId: string): string =>
  `${baseURL.replace(/\/$/, '')}/share/${shareId}`;
