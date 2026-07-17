/**
 * Row shape inserted into `messages_search`. All values are the CH column
 * types serialized for `JSONEachRow`: UUIDs as strings, `updated_at` as an
 * ISO-8601 string (best_effort-parsed), `is_deleted` as `0 | 1`.
 */
export interface MessageSearchRow {
  message_id: string;
  conversation_id: string;
  user_id: string;
  tenant_id: string;
  sender: string;
  text: string;
  updated_at: string;
  is_deleted: 0 | 1;
}

/** Row shape inserted into `convos_search`. */
export interface ConvoSearchRow {
  conversation_id: string;
  user_id: string;
  tenant_id: string;
  title: string;
  tags: string[];
  updated_at: string;
  is_deleted: 0 | 1;
}

/**
 * Full ORDER BY key a removal path must supply so a ReplacingMergeTree
 * tombstone replaces the exact prior version. `messageId` is absent for
 * conversation-level removals.
 */
export interface SearchRemovalKey {
  messageId?: string;
  conversationId: string;
  userId: string;
}

/**
 * Store-agnostic document the DAL search-sync helpers consume, built from a persisted PG
 * `RETURNING` row (never a hydrated mongoose `Document`). `text` is the search body
 * (`search_text`, already content-flattened at write); `content` is the raw parts, flattened into
 * `text` on the spot when present. `updatedAt` seeds the ReplacingMergeTree version and `tenantId`
 * the tenant-scoped ORDER BY key.
 */
export interface SearchSyncDoc {
  messageId?: string;
  conversationId?: string;
  title?: string;
  text?: string;
  content?: unknown;
  unfinished?: boolean;
  isTemporary: boolean;
  expiredAt: Date | null;
  user?: string;
  sender?: string;
  tags?: string[];
  tenantId?: string;
  updatedAt?: Date;
  /** Remaining indexed/filterable columns the DAL carries verbatim. */
  [key: string]: unknown;
}
