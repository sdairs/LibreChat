import { getInsertTenantId } from '~/db';
import { getClickHouse } from './client';

/** Default hit ceiling for a search — a strict superset of the legacy implicit 20 (§5). */
export const SEARCH_HIT_LIMIT = 100;

/** Read-path options: the authenticated user and an optional hit cap. */
export interface SearchIndexOptions {
  user: string;
  limit?: number;
}

/**
 * Runs the common id-lookup against a search table: FINAL-deduped, scoped by the
 * explicit `(tenant_id, user_id)` predicate (CH has no RLS — every query carries
 * both, mirroring the PG-side rule), matched via `hasAnyTokens` over
 * `lowerUTF8`-folded haystack and needle so search stays case-insensitive
 * (Meilisearch parity — `hasAnyTokens` alone is case-sensitive), ordered by
 * recency. Case folding makes the text skip-index inapplicable, but the primary
 * key already prunes the scan to the `(tenant_id, user_id)` slice. Returns the
 * matching ids only; the DAL rehydrates rows from Postgres. No-ops to `[]` when
 * search is disabled or the query has no tokens.
 */
async function searchIndex(
  table: string,
  idColumn: string,
  textColumn: string,
  query: string,
  { user, limit = SEARCH_HIT_LIMIT }: SearchIndexOptions,
): Promise<string[]> {
  const client = getClickHouse();
  if (!client || !query.trim()) {
    return [];
  }
  const resultSet = await client.query({
    query: `SELECT ${idColumn} AS id FROM ${table} FINAL
WHERE tenant_id = {t:String} AND user_id = {u:UUID} AND hasAnyTokens(lowerUTF8(${textColumn}), lowerUTF8({q:String}))
ORDER BY updated_at DESC
LIMIT {n:UInt32}`,
    query_params: { t: getInsertTenantId(), u: user, q: query, n: limit },
    format: 'JSONEachRow',
  });
  const rows = await resultSet.json<{ id: string }>();
  return rows.map((row) => row.id);
}

/** Full-text message search — returns matching `message_id`s, recency-ordered. */
export function searchMessagesIndex(query: string, opts: SearchIndexOptions): Promise<string[]> {
  return searchIndex('messages_search', 'message_id', 'text', query, opts);
}

/** Full-text conversation search — returns matching `conversation_id`s, recency-ordered. */
export function searchConversationsIndex(
  query: string,
  opts: SearchIndexOptions,
): Promise<string[]> {
  return searchIndex('convos_search', 'conversation_id', 'title', query, opts);
}
