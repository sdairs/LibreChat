import { parseTextParts } from 'librechat-data-provider';

import type { OnSearchExpired } from '~/db/sweeper';
import type { MessageSearchRow, ConvoSearchRow, SearchRemovalKey, SearchSyncDoc } from './rows';

import { getClickHouse, insertAsync } from './client';
import { getInsertTenantId } from '~/db';
import logger from '~/config/winston';

const MESSAGES_TABLE = 'messages_search';
const CONVOS_TABLE = 'convos_search';

/** A row is searchable when it is a retained, non-temporary record (datastack §6 visibility rule). */
function isSyncableDoc(doc: SearchSyncDoc): boolean {
  const { expiredAt } = doc;
  const active = expiredAt == null || new Date(expiredAt).getTime() > Date.now();
  return doc.isTemporary === false && active;
}

/** ISO-8601 rendering of a `Date`, falling back to now for an absent value. */
function toIso(value?: Date): string {
  return value instanceof Date ? value.toISOString() : new Date().toISOString();
}

/** The search body: the pre-flattened `text`, or content parts flattened on the spot. */
function resolveText(doc: SearchSyncDoc): string {
  if (Array.isArray(doc.content)) {
    return parseTextParts(doc.content, false, { includeSteer: true });
  }
  return typeof doc.text === 'string' ? doc.text : '';
}

/**
 * Builds a `messages_search` row. A tombstone (`is_deleted = 1`) carries the current instant so it
 * wins the ReplacingMergeTree version race against the live row it hides; a live row preserves the
 * source `updated_at` so reconciliation's `max(updated_at)` comparison stays exact (§4).
 */
function buildMessageRow(doc: SearchSyncDoc, isDeleted: 0 | 1): MessageSearchRow {
  return {
    message_id: String(doc.messageId ?? ''),
    conversation_id: String(doc.conversationId ?? ''),
    user_id: String(doc.user ?? ''),
    tenant_id: typeof doc.tenantId === 'string' ? doc.tenantId : '',
    sender: typeof doc.sender === 'string' ? doc.sender : '',
    text: resolveText(doc),
    updated_at: isDeleted === 1 ? new Date().toISOString() : toIso(doc.updatedAt),
    is_deleted: isDeleted,
  };
}

/** Builds a `convos_search` row (see {@link buildMessageRow} for the `updated_at` rule). */
function buildConvoRow(doc: SearchSyncDoc, isDeleted: 0 | 1): ConvoSearchRow {
  return {
    conversation_id: String(doc.conversationId ?? ''),
    user_id: String(doc.user ?? ''),
    tenant_id: typeof doc.tenantId === 'string' ? doc.tenantId : '',
    title: typeof doc.title === 'string' ? doc.title : '',
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    updated_at: isDeleted === 1 ? new Date().toISOString() : toIso(doc.updatedAt),
    is_deleted: isDeleted,
  };
}

/**
 * Lightweight `DELETE … WHERE <column> IN (<ids>)` on a search table — the sanctioned bulk purge
 * (`insert-mutation-avoid-delete` carve-out for occasional conversation-scoped/expiry deletes).
 * `table`/`column` are internal constants (never user input); ids are query-bound. Fire-and-forget
 * (`lightweight_deletes_sync: 0`) and never throws — search data is derived and self-heals.
 */
async function lightweightDelete(table: string, column: string, ids: string[]): Promise<void> {
  const client = getClickHouse();
  if (!client || ids.length === 0) {
    return;
  }
  try {
    await client.command({
      query: `DELETE FROM ${table} WHERE ${column} IN ({ids:Array(UUID)})`,
      query_params: { ids },
      clickhouse_settings: { lightweight_deletes_sync: '0' },
    });
  } catch (error) {
    logger.error(
      `[clickhouse] lightweight delete on ${table} failed; reconciliation will self-heal`,
      error,
    );
  }
}

/**
 * Dual-writes saved messages to `messages_search`. A non-syncable (temporary/expired) doc emits an
 * `is_deleted` tombstone on the same ORDER BY key so a visible→temporary/expired flip hides the
 * prior row; `unfinished` messages are skipped entirely. Fire-and-forget — never throws.
 */
export async function syncMessagesToSearch(
  docs: Array<SearchSyncDoc | null | undefined>,
): Promise<void> {
  const rows: MessageSearchRow[] = [];
  for (const doc of docs) {
    if (!doc || doc.unfinished) {
      continue;
    }
    rows.push(buildMessageRow(doc, isSyncableDoc(doc) ? 0 : 1));
  }
  await insertAsync(MESSAGES_TABLE, rows);
}

/**
 * Dual-writes a saved conversation to `convos_search`, tombstoning non-syncable rows. The legacy
 * title-unchanged read-before-write skip is dropped — a ReplacingMergeTree async insert is cheaper
 * than the read and dedups on merge.
 */
export async function syncConversationToSearch(
  doc: SearchSyncDoc | null | undefined,
): Promise<void> {
  if (!doc || doc.unfinished) {
    return;
  }
  await insertAsync(CONVOS_TABLE, [buildConvoRow(doc, isSyncableDoc(doc) ? 0 : 1)]);
}

/**
 * Tombstones messages by their full ORDER BY key. The DAL supplies `{ messageId, conversationId,
 * userId }` from `DELETE … RETURNING`; `tenant_id` comes from the active insert context (the same
 * tenant the rows were indexed under). Used by the per-message and branch-of-conversation delete
 * paths — insert-only, fire-and-forget.
 */
export async function removeMessagesFromSearch(keys: SearchRemovalKey[]): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  const tenantId = getInsertTenantId();
  const now = new Date().toISOString();
  const rows: MessageSearchRow[] = keys.map((key) => ({
    message_id: String(key.messageId ?? ''),
    conversation_id: key.conversationId,
    user_id: key.userId,
    tenant_id: tenantId,
    sender: '',
    text: '',
    updated_at: now,
    is_deleted: 1,
  }));
  await insertAsync(MESSAGES_TABLE, rows);
}

/**
 * Purges a conversation's search rows by `conversation_id`. `messagesOnly` targets
 * `messages_search` (the conversation-scoped message delete); otherwise `convos_search` (the
 * conversation delete). The ownership rule (§3.3): `deleteMessages` purges `messages_search`,
 * `deleteConvos` purges `convos_search` — never both tables from one method.
 */
export async function purgeConversationsFromSearch(
  conversationIds: string[],
  options: { messagesOnly?: boolean } = {},
): Promise<void> {
  const table = options.messagesOnly ? MESSAGES_TABLE : CONVOS_TABLE;
  await lightweightDelete(table, 'conversation_id', conversationIds);
}

/**
 * The P4 retention sweeper's {@link OnSearchExpired} seam, backed by ClickHouse. Expired rows are
 * hard-deleted from Postgres, so their search entries are removed with a lightweight `DELETE` keyed
 * on the client id the sweeper returns. A ReplacingMergeTree tombstone is impossible here: the
 * sweep crosses tenants under `runAsSystem` and returns only the client id, not the full
 * `(tenant_id, user_id, conversation_id[, message_id])` ORDER BY key a tombstone must match — so
 * the purge (which keys on the client id alone) is the correct, and only viable, mechanism.
 */
export const onSearchExpired: OnSearchExpired = async (kind, ids) => {
  if (kind === 'conversation') {
    await lightweightDelete(CONVOS_TABLE, 'conversation_id', ids);
    return;
  }
  await lightweightDelete(MESSAGES_TABLE, 'message_id', ids);
};
