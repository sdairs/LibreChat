import { nanoid } from 'nanoid';
import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { Constants, ContentTypes, FileSources, ResourceType } from 'librechat-data-provider';

import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type * as t from '~/types';

import { searchConversationsIndex } from '~/clickhouse';
import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { aclEntries, conversations, files, messages, sharedLinks } from '~/db/schema';
import logger from '~/config/winston';

/** UUID v4/v7 matcher — guards `file_id` lookups (jsonb refs may carry non-uuid ids). */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ShareServiceError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'ShareServiceError';
    this.code = code;
  }
}

/** Active-link predicate: no expiry, or the expiry is still in the future (Mongo `activeExpirationFilter`). */
const activeExpiration = (): SQL =>
  sql`(${sharedLinks.expiredAt} IS NULL OR ${sharedLinks.expiredAt} > now())`;

/** Sortable columns for the shared-links list cursor. */
const SHARE_SORT_COLUMNS: Record<string, AnyPgColumn> = {
  createdAt: sharedLinks.createdAt,
  updatedAt: sharedLinks.updatedAt,
};

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape and
 * presented as the frozen client-contract type (plain object with string ids at runtime).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Columns hydrated from `messages` for shared-link rendering (excludes `_id`/`user`, §2c). */
const hydrateColumns = {
  id: messages.id,
  messageId: messages.messageId,
  parentMessageId: messages.parentMessageId,
  conversationId: messages.conversationId,
  sender: messages.sender,
  text: messages.text,
  content: messages.content,
  iconUrl: messages.iconUrl,
  model: messages.model,
  isCreatedByUser: messages.isCreatedByUser,
  createdAt: messages.createdAt,
  updatedAt: messages.updatedAt,
  tokenCount: messages.tokenCount,
  unfinished: messages.unfinished,
  error: messages.error,
  finishReason: messages.finishReason,
  manualSkills: messages.manualSkills,
  alwaysAppliedSkills: messages.alwaysAppliedSkills,
  quotes: messages.quotes,
  files: messages.files,
  attachments: messages.attachments,
} as const;

type HydratedRow = Pick<
  typeof messages.$inferSelect,
  | 'id'
  | 'messageId'
  | 'parentMessageId'
  | 'conversationId'
  | 'sender'
  | 'text'
  | 'content'
  | 'iconUrl'
  | 'model'
  | 'isCreatedByUser'
  | 'createdAt'
  | 'updatedAt'
  | 'tokenCount'
  | 'unfinished'
  | 'error'
  | 'finishReason'
  | 'manualSkills'
  | 'alwaysAppliedSkills'
  | 'quotes'
  | 'files'
  | 'attachments'
>;

/** Maps a hydrated `messages` row to the lean `IMessage` shape the anonymizers consume. */
function toHydratedMessage(row: HydratedRow): t.IMessage {
  return toLean<t.IMessage>(
    stripNulls({
      messageId: row.messageId,
      parentMessageId: row.parentMessageId,
      conversationId: row.conversationId,
      sender: row.sender,
      text: row.text,
      content: row.content as t.IMessage['content'],
      iconURL: row.iconUrl,
      model: row.model,
      isCreatedByUser: row.isCreatedByUser,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      tokenCount: row.tokenCount,
      unfinished: row.unfinished,
      error: row.error,
      finish_reason: row.finishReason,
      manualSkills: row.manualSkills,
      alwaysAppliedSkills: row.alwaysAppliedSkills,
      quotes: row.quotes,
      files: row.files as t.IMessage['files'],
      attachments: row.attachments as t.IMessage['attachments'],
    }),
  );
}

/** Loads a conversation's messages for a user, ordered oldest-first (the stored share order). */
async function loadConversationMessages(
  user: string,
  conversationId: string,
): Promise<HydratedRow[]> {
  return getDb()
    .select(hydrateColumns)
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.userId, user)))
    .orderBy(asc(messages.createdAt));
}

/** Hydrates the messages referenced by a shared link's `message_ids` (internal PKs), oldest-first. */
async function loadMessagesByIds(messageIds: string[]): Promise<t.IMessage[]> {
  if (!messageIds.length) {
    return [];
  }
  const rows = await getDb()
    .select(hydrateColumns)
    .from(messages)
    .where(inArray(messages.id, messageIds))
    .orderBy(asc(messages.createdAt));
  return rows.map(toHydratedMessage);
}

function memoizedAnonymizeId(prefix: string) {
  const memo = new Map<string, string>();
  return (id: string) => {
    if (!memo.has(id)) {
      memo.set(id, `${prefix}_${nanoid()}`);
    }
    return memo.get(id) as string;
  };
}

const anonymizeConvoId = memoizedAnonymizeId('convo');
const anonymizeAssistantId = memoizedAnonymizeId('a');
const anonymizeMessageId = (id: string) =>
  id === Constants.NO_PARENT ? id : memoizedAnonymizeId('msg')(id);

/**
 * Storage- and identity-internal fields that must never be exposed through a
 * public shared link. Everything else on a file/attachment — including the
 * `filepath`/`preview` render URLs, dimensions, and tool-call payloads such as
 * `toolCallId` and search results — is render data the shared view needs, so it
 * is preserved. (`storageKey` is the raw object key and is dropped; `filepath`
 * is the URL the share renderer actually loads, so it is kept.)
 */
const SENSITIVE_SHARED_FILE_FIELDS = new Set([
  '_id',
  '__v',
  'user',
  'tenantId',
  'storageRegion',
  'storageKey',
  'temp_file_id',
  'message',
  'source',
  'filterSource',
  'context',
  'embedded',
  'usage',
  'metadata',
]);

/**
 * Strip storage/identity-internal fields from a file or attachment while keeping
 * render-relevant data (including tool-call payloads keyed by tool name).
 */
function sanitizeSharedFile(value: unknown): t.SharedFile | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const result: t.SharedFile = {};
  for (const [key, fieldValue] of Object.entries(value as Record<string, unknown>)) {
    if (!SENSITIVE_SHARED_FILE_FIELDS.has(key)) {
      result[key] = fieldValue;
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

function sanitizeSharedFiles(files: unknown): t.SharedFile[] | undefined {
  if (!Array.isArray(files)) {
    return undefined;
  }

  const sanitized = files
    .map(sanitizeSharedFile)
    .filter((file): file is t.SharedFile => file != null);

  return sanitized.length > 0 ? sanitized : undefined;
}

/**
 * Sources backed by a durable stored object that the share-scoped routes can
 * stream with only `storageKey`/`filepath` + the request. Sources requiring
 * owner-specific credentials (openai/azure assistants, execute_code, vectordb,
 * OCR/parser pipelines) are skipped — those files degrade to a 404 in the share
 * view. `FileSources.text` is intentionally excluded: its `filepath` is a Multer
 * temp path that the upload route deletes, so there is nothing durable to stream.
 */
const SNAPSHOT_STREAMABLE_SOURCES = new Set<string>([
  FileSources.local,
  FileSources.s3,
  FileSources.cloudfront,
  FileSources.azure_blob,
  FileSources.firebase,
]);

/** Collect `file_id`s from a message's `files`/`attachments` array into `target`. */
function collectFileIds(items: unknown, target: Set<string>): void {
  if (!Array.isArray(items)) {
    return;
  }
  for (const item of items) {
    if (item && typeof item === 'object') {
      const fileId = (item as { file_id?: unknown }).file_id;
      if (typeof fileId === 'string' && fileId) {
        target.add(fileId);
      }
    }
  }
}

type SteerLikePart = { type?: unknown; files?: unknown };

function isSteerPartWithFiles(part: unknown): part is SteerLikePart {
  return (
    part != null &&
    typeof part === 'object' &&
    (part as SteerLikePart).type === ContentTypes.STEER &&
    (part as SteerLikePart).files !== undefined
  );
}

/** Collect `file_id`s carried by steer parts inside a message's content array. */
function collectSteerFileIds(content: unknown, target: Set<string>): void {
  if (!Array.isArray(content)) {
    return;
  }
  for (const part of content) {
    if (isSteerPartWithFiles(part)) {
      collectFileIds(part.files, target);
    }
  }
}

/**
 * Build the per-share file snapshot from the messages being shared. Captures only
 * the metadata the share-scoped routes need to stream each file; references the
 * original stored object (no byte copy). The lookup is scoped to the sharing
 * user's own files so a message referencing another user's `file_id` can never
 * widen access to it. Preview text/status is intentionally NOT embedded — it is
 * read live from the file record so snapshots stay small and never go stale.
 */
async function buildFileSnapshots(
  messagesList: t.IMessage[],
  ownerId?: string,
): Promise<t.SharedFileSnapshot[]> {
  if (!ownerId) {
    return [];
  }

  const fileIds = new Set<string>();
  for (const message of messagesList) {
    collectFileIds(message.files, fileIds);
    collectFileIds(message.attachments, fileIds);
    collectSteerFileIds(message.content, fileIds);
  }

  const validIds = [...fileIds].filter((id) => UUID_REGEX.test(id));
  if (validIds.length === 0) {
    return [];
  }

  const rows = await getDb()
    .select({
      fileId: files.fileId,
      source: files.source,
      storageKey: files.storageKey,
      filepath: files.filepath,
      type: files.type,
      filename: files.filename,
      bytes: files.bytes,
      width: files.width,
      height: files.height,
      model: files.model,
      previewRevision: files.previewRevision,
      tenantId: files.tenantId,
    })
    .from(files)
    .where(and(inArray(files.fileId, validIds), eq(files.userId, ownerId)));

  const snapshots: t.SharedFileSnapshot[] = [];
  for (const file of rows) {
    const source = file.source ?? FileSources.local;
    if (!SNAPSHOT_STREAMABLE_SOURCES.has(source)) {
      continue;
    }
    snapshots.push({
      file_id: file.fileId,
      source,
      storageKey: file.storageKey ?? undefined,
      filepath: file.filepath,
      type: file.type,
      filename: file.filename,
      bytes: file.bytes,
      width: file.width ?? undefined,
      height: file.height ?? undefined,
      model: file.model ?? undefined,
      previewRevision: file.previewRevision ?? undefined,
      tenantId: file.tenantId,
    });
  }
  return snapshots;
}

/** Share-scoped file route that serves a snapshotted file independent of owner ACL. */
function shareFileRoute(shareId: string, fileId: string): string {
  return `/api/share/${shareId}/files/${encodeURIComponent(fileId)}`;
}

/**
 * Point a snapshotted file's render URLs at the share-scoped route so viewers load
 * it through the authorized share path (and the owner's storage path is not leaked).
 */
function applyShareFileRoute(
  file: t.SharedFile,
  shareId: string,
  snapshotIds: Set<string>,
): t.SharedFile {
  const fileId = file.file_id;
  if (typeof fileId === 'string' && snapshotIds.has(fileId)) {
    const route = shareFileRoute(shareId, fileId);
    const next: t.SharedFile = { ...file, filepath: route };
    if (file.preview !== undefined) {
      next.preview = route;
    }
    return next;
  }
  // Not snapshotted (e.g. a non-streamable source on an included link): neutralize
  // the render URLs so the owner's original path can't be loaded through the share.
  const next: t.SharedFile = { ...file };
  delete next.filepath;
  delete next.preview;
  return next;
}

/**
 * Steer parts persisted inline in `message.content` carry the same user file
 * refs as a message's top-level `files`, so they follow the identical share
 * policy: dropped entirely when files are excluded from the link, sanitized and
 * rewritten to the share-scoped route (with anonymized ids) when included.
 * Returns the original array untouched when no steer part carries files.
 */
export function anonymizeSharedContent(
  content: unknown[] | undefined,
  params: {
    newConvoId: string;
    newMessageId: string;
    shareId: string;
    snapshotIds: Set<string>;
    includeFiles: boolean;
  },
): unknown[] | undefined {
  if (!Array.isArray(content)) {
    return content;
  }

  let result: unknown[] | null = null;
  for (let i = 0; i < content.length; i++) {
    const part = content[i];
    if (!isSteerPartWithFiles(part)) {
      continue;
    }
    const { files: rawFiles, ...rest } = part as Record<string, unknown>;
    const files = params.includeFiles
      ? sanitizeSharedFiles(rawFiles)?.map((file) =>
          applyShareFileRoute(
            {
              ...file,
              ...(file.conversationId !== undefined && { conversationId: params.newConvoId }),
              ...(file.messageId !== undefined && { messageId: params.newMessageId }),
            },
            params.shareId,
            params.snapshotIds,
          ),
        )
      : undefined;
    if (result == null) {
      result = [...content];
    }
    result[i] = files ? { ...rest, files } : rest;
  }
  return result ?? content;
}

/**
 * Only surface a model name when it is an (already-anonymized) assistant id;
 * otherwise omit it so the underlying provider/model is not disclosed.
 */
function anonymizeSharedModel(model?: string): string | undefined {
  if (!model?.startsWith('asst_')) {
    return undefined;
  }
  return anonymizeAssistantId(model);
}

/**
 * Build the public, anonymized view of shared messages. An allowlist of
 * render-relevant fields keeps internal message fields (endpoint, plugin(s),
 * metadata, etc.) out of the payload, while user files and tool-call attachments
 * are sanitized field by field so render data (uploaded files, `toolCallId`,
 * search results, generated outputs) is preserved without leaking storage internals.
 */
function anonymizeMessages(
  messages: t.IMessage[],
  newConvoId: string,
  shareId: string,
  snapshotIds: Set<string>,
  includeFiles: boolean,
): t.SharedMessage[] {
  if (!Array.isArray(messages)) {
    return [];
  }

  const idMap = new Map<string, string>();
  return messages.map((message) => {
    const newMessageId = anonymizeMessageId(message.messageId);
    idMap.set(message.messageId, newMessageId);

    // When files are not shared for this link, omit files/attachments entirely so
    // viewers can't load them through the owner's original (e.g. static) paths.
    const attachments = includeFiles
      ? sanitizeSharedFiles(message.attachments)?.map((attachment) =>
          applyShareFileRoute(
            {
              ...attachment,
              messageId: newMessageId,
              conversationId: newConvoId,
            },
            shareId,
            snapshotIds,
          ),
        )
      : undefined;
    // Persisted file records can carry the original conversation/message ids;
    // rewrite them to the anonymized ids so shared files don't expose them.
    const files = includeFiles
      ? sanitizeSharedFiles(message.files)?.map((file) =>
          applyShareFileRoute(
            {
              ...file,
              ...(file.conversationId !== undefined && { conversationId: newConvoId }),
              ...(file.messageId !== undefined && { messageId: newMessageId }),
            },
            shareId,
            snapshotIds,
          ),
        )
      : undefined;
    const model = anonymizeSharedModel(message.model);

    return {
      messageId: newMessageId,
      parentMessageId:
        idMap.get(message.parentMessageId || '') ||
        anonymizeMessageId(message.parentMessageId || ''),
      conversationId: newConvoId,
      sender: message.sender,
      text: message.text,
      content: anonymizeSharedContent(message.content, {
        newConvoId,
        newMessageId,
        shareId,
        snapshotIds,
        includeFiles,
      }),
      ...(message.iconURL && { iconURL: message.iconURL }),
      ...(model && { model }),
      isCreatedByUser: message.isCreatedByUser,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
      tokenCount: message.tokenCount,
      unfinished: message.unfinished,
      error: message.error,
      finish_reason: message.finish_reason,
      ...(message.manualSkills && { manualSkills: message.manualSkills }),
      ...(message.alwaysAppliedSkills && { alwaysAppliedSkills: message.alwaysAppliedSkills }),
      ...(message.quotes && { quotes: message.quotes }),
      ...(files && { files }),
      ...(attachments && { attachments }),
    };
  });
}

/**
 * Filter messages up to and including the target message (branch-specific)
 * Similar to getMessagesUpToTargetLevel from fork utilities
 */
function getMessagesUpToTarget(messages: t.IMessage[], targetMessageId: string): t.IMessage[] {
  if (!messages || messages.length === 0) {
    return [];
  }

  // If only one message and it's the target, return it
  if (messages.length === 1 && messages[0]?.messageId === targetMessageId) {
    return messages;
  }

  // Create a map of parentMessageId to children messages
  const parentToChildrenMap = new Map<string, t.IMessage[]>();
  for (const message of messages) {
    const parentId = message.parentMessageId || Constants.NO_PARENT;
    if (!parentToChildrenMap.has(parentId)) {
      parentToChildrenMap.set(parentId, []);
    }
    parentToChildrenMap.get(parentId)?.push(message);
  }

  // Find the target message
  const targetMessage = messages.find((msg) => msg.messageId === targetMessageId);
  if (!targetMessage) {
    // If target not found, return all messages for backwards compatibility
    return messages;
  }

  const visited = new Set<string>();
  const rootMessages = parentToChildrenMap.get(Constants.NO_PARENT) || [];
  let currentLevel = rootMessages.length > 0 ? [...rootMessages] : [targetMessage];
  const results = new Set<t.IMessage>(currentLevel);

  // Check if the target message is at the root level
  if (
    currentLevel.some((msg) => msg.messageId === targetMessageId) &&
    targetMessage.parentMessageId === Constants.NO_PARENT
  ) {
    return Array.from(results);
  }

  // Iterate level by level until the target is found
  let targetFound = false;
  while (!targetFound && currentLevel.length > 0) {
    const nextLevel: t.IMessage[] = [];
    for (const node of currentLevel) {
      if (visited.has(node.messageId)) {
        continue;
      }
      visited.add(node.messageId);
      const children = parentToChildrenMap.get(node.messageId) || [];
      for (const child of children) {
        if (visited.has(child.messageId)) {
          continue;
        }
        nextLevel.push(child);
        results.add(child);
        if (child.messageId === targetMessageId) {
          targetFound = true;
        }
      }
    }
    currentLevel = nextLevel;
  }

  return Array.from(results);
}

/** Factory function that returns the Postgres-backed share methods */
export function createShareMethods(): {
  getSharedLink: (user: string, conversationId: string) => Promise<t.GetShareLinkResult>;
  getSharedLinks: (
    user: string,
    pageParam?: Date,
    pageSize?: number,
    sortBy?: string,
    sortDirection?: string,
    search?: string,
  ) => Promise<t.SharedLinksResult>;
  createSharedLink: (
    user: string,
    conversationId: string,
    targetMessageId?: string,
    expiredAt?: Date,
    snapshotFiles?: boolean,
  ) => Promise<t.CreateShareResult>;
  updateSharedLink: (
    user: string,
    shareId: string,
    targetMessageId?: string,
    expiredAt?: Date | null,
    snapshotFiles?: boolean,
  ) => Promise<t.UpdateShareResult>;
  deleteSharedLink: (user: string, shareId: string) => Promise<t.DeleteShareResult | null>;
  getSharedMessages: (
    shareId: string,
    shareObjectId?: string,
    options?: { snapshotFiles?: boolean },
  ) => Promise<t.SharedMessagesResult | null>;
  getSharedLinkFile: (
    shareId: string,
    fileId: string,
  ) => Promise<{ file: t.SharedFileSnapshot | null; hasSnapshots: boolean; optedOut: boolean }>;
  backfillSharedLinkFiles: (
    shareId: string,
    fileId?: string,
  ) => Promise<t.SharedFileSnapshot | t.SharedFileSnapshot[] | null>;
  deleteAllSharedLinks: (
    user: string,
  ) => Promise<t.DeleteAllSharesResult & { deletedIds: string[] }>;
  deleteConvoSharedLink: (
    user: string,
    conversationId: string,
  ) => Promise<t.DeleteAllSharesResult & { deletedIds: string[] }>;
  getSharedLinkConversationId: (user: string, shareId: string) => Promise<string | null>;
  getSharedLinkOwner: (id: string) => Promise<string | null>;
  getSharedLinkById: (id: string) => Promise<{ _id: string; expiredAt?: Date } | null>;
  deleteSharedLinkById: (id: string) => Promise<void>;
  getSharedLinkForAccess: (shareId: string) => Promise<{ _id: string; tenantId: string } | null>;
  setSharedLinkAclExpiration: (resourceId: string, expiredAt: Date | null) => Promise<void>;
} {
  /**
   * Get shared messages for a share link
   */
  async function getSharedMessages(
    shareId: string,
    shareObjectId?: string,
    options?: { snapshotFiles?: boolean },
  ): Promise<t.SharedMessagesResult | null> {
    try {
      const db = getDb();
      const cond = shareObjectId
        ? and(eq(sharedLinks.id, shareObjectId), activeExpiration())
        : and(eq(sharedLinks.shareId, shareId), activeExpiration());

      const [share] = await db
        .select({
          id: sharedLinks.id,
          conversationId: sharedLinks.conversationId,
          title: sharedLinks.title,
          userId: sharedLinks.userId,
          shareId: sharedLinks.shareId,
          targetMessageId: sharedLinks.targetMessageId,
          snapshotFiles: sharedLinks.snapshotFiles,
          fileSnapshots: sharedLinks.fileSnapshots,
          messageIds: sharedLinks.messageIds,
          createdAt: sharedLinks.createdAt,
          updatedAt: sharedLinks.updatedAt,
        })
        .from(sharedLinks)
        .where(cond)
        .limit(1);

      if (!share?.conversationId) {
        return null;
      }

      /** Filtered messages based on targetMessageId if present (branch-specific sharing) */
      let messagesToShare = await loadMessagesByIds(share.messageIds);
      if (share.targetMessageId) {
        messagesToShare = getMessagesUpToTarget(messagesToShare, share.targetMessageId);
      }

      const newConvoId = anonymizeConvoId(share.conversationId);
      const resolvedShareId = share.shareId || shareId;

      /**
       * Files are included only when the admin feature is enabled (options) AND the
       * link's own choice wasn't opted out (`snapshotFiles === false`). Legacy links
       * (no snapshot yet, `file_snapshots IS NULL`) are backfilled here so their first
       * view rewrites correctly.
       */
      const adminEnabled = options?.snapshotFiles !== false;
      const perLinkEnabled = share.snapshotFiles !== false;
      const includeFiles = adminEnabled && perLinkEnabled;
      let fileSnapshots = (share.fileSnapshots as t.SharedFileSnapshot[] | null) ?? undefined;
      if (includeFiles && fileSnapshots === undefined && share.id) {
        fileSnapshots = await buildFileSnapshots(messagesToShare, share.userId ?? undefined);
        await db.update(sharedLinks).set({ fileSnapshots }).where(eq(sharedLinks.id, share.id));
      }
      const snapshotIds = includeFiles
        ? new Set<string>((fileSnapshots ?? []).map((snapshot) => snapshot.file_id))
        : new Set<string>();

      return {
        shareId: resolvedShareId,
        title: share.title ?? undefined,
        createdAt: share.createdAt,
        updatedAt: share.updatedAt,
        conversationId: newConvoId,
        messages: anonymizeMessages(
          messagesToShare,
          newConvoId,
          resolvedShareId,
          snapshotIds,
          includeFiles,
        ),
      };
    } catch (error) {
      logger.error('[getSharedMessages] Error getting share link', {
        error: error instanceof Error ? error.message : 'Unknown error',
        shareId,
      });
      throw new ShareServiceError('Error getting share link', 'SHARE_FETCH_ERROR');
    }
  }

  /**
   * Get shared links for a specific user with pagination and search
   */
  async function getSharedLinks(
    user: string,
    pageParam?: Date,
    pageSize: number = 10,
    sortBy: string = 'createdAt',
    sortDirection: string = 'desc',
    search?: string,
  ): Promise<t.SharedLinksResult> {
    try {
      const sortColumn = SHARE_SORT_COLUMNS[sortBy] ?? sharedLinks.createdAt;
      const conds: SQL[] = [eq(sharedLinks.userId, user), activeExpiration()];

      if (pageParam) {
        conds.push(
          sortDirection === 'desc' ? lt(sortColumn, pageParam) : gt(sortColumn, pageParam),
        );
      }

      if (search && search.trim()) {
        try {
          const conversationIds = await searchConversationsIndex(search, { user });
          if (!conversationIds.length) {
            return { links: [], nextCursor: undefined, hasNextPage: false };
          }
          conds.push(inArray(sharedLinks.conversationId, conversationIds));
        } catch (searchError) {
          logger.error('[getSharedLinks] Error during search', {
            error: searchError instanceof Error ? searchError.message : 'Unknown error',
            user,
          });
          return { links: [], nextCursor: undefined, hasNextPage: false };
        }
      }

      const rows = await getDb()
        .select({
          shareId: sharedLinks.shareId,
          title: sharedLinks.title,
          createdAt: sharedLinks.createdAt,
          updatedAt: sharedLinks.updatedAt,
          conversationId: sharedLinks.conversationId,
        })
        .from(sharedLinks)
        .where(and(...conds))
        .orderBy(sortDirection === 'desc' ? desc(sortColumn) : asc(sortColumn))
        .limit(pageSize + 1);

      const hasNextPage = rows.length > pageSize;
      const links = rows.slice(0, pageSize);

      const last = links[links.length - 1];
      let nextCursor: Date | undefined;
      if (hasNextPage && last) {
        nextCursor = sortBy === 'updatedAt' ? last.updatedAt : last.createdAt;
      }

      return {
        links: links.map((link) => ({
          shareId: link.shareId || '',
          title: link.title || 'Untitled',
          createdAt: link.createdAt || new Date(),
          conversationId: link.conversationId,
        })),
        nextCursor,
        hasNextPage,
      };
    } catch (error) {
      logger.error('[getSharedLinks] Error getting shares', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
      });
      throw new ShareServiceError('Error getting shares', 'SHARES_FETCH_ERROR');
    }
  }

  /**
   * Delete all shared links for a user
   */
  async function deleteAllSharedLinks(
    user: string,
  ): Promise<t.DeleteAllSharesResult & { deletedIds: string[] }> {
    // `shared_links.user_id` is a uuid column, so a non-uuid owner id can own no rows.
    // Feeding one to the `= $1` predicate fails the server-side uuid cast (SQLSTATE 22P02)
    // rather than matching nothing, so short-circuit to an empty result instead of throwing.
    if (!user || !UUID_REGEX.test(user)) {
      return { message: 'All shared links deleted successfully', deletedCount: 0, deletedIds: [] };
    }
    try {
      const deleted = await getDb()
        .delete(sharedLinks)
        .where(eq(sharedLinks.userId, user))
        .returning({ id: sharedLinks.id });
      return {
        message: 'All shared links deleted successfully',
        deletedCount: deleted.length,
        deletedIds: deleted.map((row) => row.id),
      };
    } catch (error) {
      logger.error('[deleteAllSharedLinks] Error deleting shared links', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
      });
      throw new ShareServiceError('Error deleting shared links', 'BULK_DELETE_ERROR');
    }
  }

  /**
   * Delete shared links by conversation ID
   */
  async function deleteConvoSharedLink(
    user: string,
    conversationId: string,
  ): Promise<t.DeleteAllSharesResult & { deletedIds: string[] }> {
    if (!user || !conversationId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }

    try {
      const deleted = await getDb()
        .delete(sharedLinks)
        .where(and(eq(sharedLinks.userId, user), eq(sharedLinks.conversationId, conversationId)))
        .returning({ id: sharedLinks.id });
      return {
        message: 'Shared links deleted successfully',
        deletedCount: deleted.length,
        deletedIds: deleted.map((row) => row.id),
      };
    } catch (error) {
      logger.error('[deleteConvoSharedLink] Error deleting shared links', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
        conversationId,
      });
      throw new ShareServiceError('Error deleting shared links', 'SHARE_DELETE_ERROR');
    }
  }

  /**
   * Create a new shared link for a conversation
   */
  async function createSharedLink(
    user: string,
    conversationId: string,
    targetMessageId?: string,
    expiredAt?: Date,
    snapshotFiles: boolean = true,
  ): Promise<t.CreateShareResult> {
    if (!user || !conversationId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }
    try {
      const db = getDb();

      const existConds: SQL[] = [
        eq(sharedLinks.conversationId, conversationId),
        eq(sharedLinks.userId, user),
        activeExpiration(),
      ];
      if (targetMessageId) {
        existConds.push(eq(sharedLinks.targetMessageId, targetMessageId));
      }
      const [existingShare] = await db
        .select({ id: sharedLinks.id })
        .from(sharedLinks)
        .where(and(...existConds))
        .limit(1);

      if (existingShare) {
        logger.error('[createSharedLink] Share already exists', {
          user,
          conversationId,
          targetMessageId,
        });
        throw new ShareServiceError('Share already exists', 'SHARE_EXISTS');
      }

      const [conversation] = await db
        .select({ title: conversations.title })
        .from(conversations)
        .where(
          and(eq(conversations.conversationId, conversationId), eq(conversations.userId, user)),
        )
        .limit(1);

      // Check if user owns the conversation
      if (!conversation) {
        throw new ShareServiceError(
          'Conversation not found or access denied',
          'CONVERSATION_NOT_FOUND',
        );
      }

      const messageRows = await loadConversationMessages(user, conversationId);
      // Check if there are any messages to share
      if (messageRows.length === 0) {
        throw new ShareServiceError('No messages to share', 'NO_MESSAGES');
      }

      const title = conversation.title || 'Untitled';
      const messageIds = messageRows.map((row) => row.id);
      const hydratedMessages = messageRows.map(toHydratedMessage);

      const fileSnapshots = snapshotFiles
        ? await buildFileSnapshots(
            targetMessageId
              ? getMessagesUpToTarget(hydratedMessages, targetMessageId)
              : hydratedMessages,
            user,
          )
        : [];

      const shareId = nanoid();
      const id = newId();
      await db.insert(sharedLinks).values({
        id,
        shareId,
        conversationId,
        userId: user,
        title,
        messageIds,
        snapshotFiles,
        ...(targetMessageId ? { targetMessageId } : {}),
        ...(expiredAt ? { expiredAt } : {}),
        ...(snapshotFiles ? { fileSnapshots } : {}),
        tenantId: getInsertTenantId(),
      });

      return { _id: id, shareId, conversationId, targetMessageId };
    } catch (error) {
      if (error instanceof ShareServiceError) {
        throw error;
      }
      logger.error('[createSharedLink] Error creating shared link', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
        conversationId,
        targetMessageId,
      });
      throw new ShareServiceError('Error creating shared link', 'SHARE_CREATE_ERROR');
    }
  }

  /**
   * Get a shared link for a conversation
   */
  async function getSharedLink(
    user: string,
    conversationId: string,
  ): Promise<t.GetShareLinkResult> {
    if (!user || !conversationId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }

    try {
      const [share] = await getDb()
        .select({
          id: sharedLinks.id,
          shareId: sharedLinks.shareId,
          targetMessageId: sharedLinks.targetMessageId,
          snapshotFiles: sharedLinks.snapshotFiles,
        })
        .from(sharedLinks)
        .where(
          and(
            eq(sharedLinks.conversationId, conversationId),
            eq(sharedLinks.userId, user),
            activeExpiration(),
          ),
        )
        .orderBy(desc(sharedLinks.updatedAt))
        .limit(1);

      if (!share) {
        return { shareId: null, success: false };
      }

      return {
        _id: share.id,
        shareId: share.shareId || null,
        targetMessageId: share.targetMessageId ?? undefined,
        snapshotFiles: share.snapshotFiles ?? undefined,
        success: true,
      };
    } catch (error) {
      logger.error('[getSharedLink] Error getting shared link', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
        conversationId,
      });
      throw new ShareServiceError('Error getting shared link', 'SHARE_FETCH_ERROR');
    }
  }

  /**
   * Update a shared link with new messages
   */
  async function updateSharedLink(
    user: string,
    shareId: string,
    targetMessageId?: string,
    expiredAt?: Date | null,
    snapshotFiles: boolean = true,
  ): Promise<t.UpdateShareResult> {
    if (!user || !shareId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }

    try {
      const db = getDb();
      const [share] = await db
        .select({
          conversationId: sharedLinks.conversationId,
          targetMessageId: sharedLinks.targetMessageId,
        })
        .from(sharedLinks)
        .where(and(eq(sharedLinks.shareId, shareId), eq(sharedLinks.userId, user)))
        .limit(1);

      if (!share) {
        throw new ShareServiceError('Share not found', 'SHARE_NOT_FOUND');
      }

      const messageRows = await loadConversationMessages(user, share.conversationId);
      const messageIds = messageRows.map((row) => row.id);
      const hydratedMessages = messageRows.map(toHydratedMessage);

      const newShareId = nanoid();
      const hasNewExpiration = expiredAt instanceof Date;
      const resolvedTargetMessageId = targetMessageId ?? share.targetMessageId ?? undefined;
      const fileSnapshots = snapshotFiles
        ? await buildFileSnapshots(
            resolvedTargetMessageId
              ? getMessagesUpToTarget(hydratedMessages, resolvedTargetMessageId)
              : hydratedMessages,
            user,
          )
        : [];

      const set: Partial<typeof sharedLinks.$inferInsert> = {
        messageIds,
        shareId: newShareId,
        snapshotFiles,
      };
      if (resolvedTargetMessageId) {
        set.targetMessageId = resolvedTargetMessageId;
      }
      if (hasNewExpiration) {
        set.expiredAt = expiredAt;
      } else if (expiredAt === null) {
        // Clear a stale expiration (Mongo `$unset: { expiredAt }`).
        set.expiredAt = null;
      }
      // Clear any prior snapshot when snapshotting is off so a disabled-feature
      // update can't keep serving stale file ids that the update dropped.
      set.fileSnapshots = snapshotFiles ? fileSnapshots : null;

      const [updatedShare] = await db
        .update(sharedLinks)
        .set(set)
        .where(and(eq(sharedLinks.shareId, shareId), eq(sharedLinks.userId, user)))
        .returning({
          id: sharedLinks.id,
          conversationId: sharedLinks.conversationId,
          targetMessageId: sharedLinks.targetMessageId,
        });

      if (!updatedShare) {
        throw new ShareServiceError('Share update failed', 'SHARE_UPDATE_ERROR');
      }

      return {
        _id: updatedShare.id,
        shareId: newShareId,
        conversationId: updatedShare.conversationId,
        targetMessageId: updatedShare.targetMessageId ?? undefined,
      };
    } catch (error) {
      logger.error('[updateSharedLink] Error updating shared link', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
        shareId,
      });
      throw new ShareServiceError(
        error instanceof ShareServiceError ? error.message : 'Error updating shared link',
        error instanceof ShareServiceError ? error.code : 'SHARE_UPDATE_ERROR',
      );
    }
  }

  /**
   * Delete a shared link
   */
  async function deleteSharedLink(
    user: string,
    shareId: string,
  ): Promise<t.DeleteShareResult | null> {
    if (!user || !shareId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }

    try {
      const [deleted] = await getDb()
        .delete(sharedLinks)
        .where(and(eq(sharedLinks.shareId, shareId), eq(sharedLinks.userId, user)))
        .returning({ id: sharedLinks.id });

      if (!deleted) {
        return null;
      }

      return {
        _id: deleted.id,
        success: true,
        shareId,
        message: 'Share deleted successfully',
      };
    } catch (error) {
      logger.error('[deleteSharedLink] Error deleting shared link', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
        shareId,
      });
      throw new ShareServiceError('Error deleting shared link', 'SHARE_DELETE_ERROR');
    }
  }

  /**
   * Resolve a single file snapshot entry for a shared link, used by the
   * share-scoped file routes to authorize a file without the owner's ACL.
   * `hasSnapshots` distinguishes a legacy share (field absent → caller may
   * backfill) from an ordinary miss (field present but file not in it → 404,
   * no rebuild). `optedOut` is the per-link "share files" choice — when true the
   * route must 404 and never backfill, so an opted-out link can't expose files.
   */
  async function getSharedLinkFile(
    shareId: string,
    fileId: string,
  ): Promise<{ file: t.SharedFileSnapshot | null; hasSnapshots: boolean; optedOut: boolean }> {
    const [share] = await getDb()
      .select({
        fileSnapshots: sharedLinks.fileSnapshots,
        snapshotFiles: sharedLinks.snapshotFiles,
      })
      .from(sharedLinks)
      .where(and(eq(sharedLinks.shareId, shareId), activeExpiration()))
      .limit(1);

    if (!share) {
      return { file: null, hasSnapshots: false, optedOut: false };
    }

    const snapshots = share.fileSnapshots as t.SharedFileSnapshot[] | null;
    const hasSnapshots = snapshots != null;
    const optedOut = share.snapshotFiles === false;
    const file = snapshots?.find((snapshot) => snapshot.file_id === fileId) ?? null;
    return { file, hasSnapshots, optedOut };
  }

  /**
   * Lazily build and persist the file snapshot for a legacy shared link that
   * predates the feature. Mirrors the lazy migration done for legacy ACL grants.
   * Returns the requested entry (or the full snapshot when no fileId is given).
   */
  async function backfillSharedLinkFiles(
    shareId: string,
    fileId?: string,
  ): Promise<t.SharedFileSnapshot | t.SharedFileSnapshot[] | null> {
    try {
      const db = getDb();
      const [share] = await db
        .select({
          userId: sharedLinks.userId,
          targetMessageId: sharedLinks.targetMessageId,
          messageIds: sharedLinks.messageIds,
        })
        .from(sharedLinks)
        .where(and(eq(sharedLinks.shareId, shareId), activeExpiration()))
        .limit(1);

      if (!share) {
        return null;
      }

      let messagesList = await loadMessagesByIds(share.messageIds);
      if (share.targetMessageId) {
        messagesList = getMessagesUpToTarget(messagesList, share.targetMessageId);
      }

      const fileSnapshots = await buildFileSnapshots(messagesList, share.userId ?? undefined);
      await db.update(sharedLinks).set({ fileSnapshots }).where(eq(sharedLinks.shareId, shareId));

      if (fileId) {
        return fileSnapshots.find((snapshot) => snapshot.file_id === fileId) ?? null;
      }
      return fileSnapshots;
    } catch (error) {
      logger.error('[backfillSharedLinkFiles] Error backfilling file snapshots', {
        error: error instanceof Error ? error.message : 'Unknown error',
        shareId,
      });
      return null;
    }
  }

  /** Resolves the conversation id of an active shared link owned by `user` (route helper). */
  async function getSharedLinkConversationId(
    user: string,
    shareId: string,
  ): Promise<string | null> {
    const [row] = await getDb()
      .select({ conversationId: sharedLinks.conversationId })
      .from(sharedLinks)
      .where(and(eq(sharedLinks.shareId, shareId), eq(sharedLinks.userId, user)))
      .limit(1);
    return row?.conversationId ?? null;
  }

  /** Resolves the owner user id of a shared link by its internal id (ACL resource id). */
  async function getSharedLinkOwner(id: string): Promise<string | null> {
    const [row] = await getDb()
      .select({ userId: sharedLinks.userId })
      .from(sharedLinks)
      .where(eq(sharedLinks.id, id))
      .limit(1);
    return row?.userId ?? null;
  }

  /**
   * Resolves a shared link by its internal id for the ACL self-heal path
   * (`ensureLinkPermissions`). Returns the id plus the link's own expiration so the
   * OWNER grant can inherit it; `expiredAt` is omitted when the link never expires.
   */
  async function getSharedLinkById(id: string): Promise<{ _id: string; expiredAt?: Date } | null> {
    const [row] = await getDb()
      .select({ id: sharedLinks.id, expiredAt: sharedLinks.expiredAt })
      .from(sharedLinks)
      .where(eq(sharedLinks.id, id))
      .limit(1);
    if (!row) {
      return null;
    }
    return row.expiredAt ? { _id: row.id, expiredAt: row.expiredAt } : { _id: row.id };
  }

  /** Deletes a shared link by its internal id (grant-failure cleanup after creation). */
  async function deleteSharedLinkById(id: string): Promise<void> {
    await getDb().delete(sharedLinks).where(eq(sharedLinks.id, id));
  }

  /**
   * Resolves an active shared link by its (globally unique, secret) shareId for the
   * access middleware. Returns the internal id (the ACL resource id) and the link's
   * tenant so the caller can run the permission check under the share's own tenant.
   * Respects the active-expiration filter; expired links resolve to `null`.
   */
  async function getSharedLinkForAccess(
    shareId: string,
  ): Promise<{ _id: string; tenantId: string } | null> {
    const [row] = await getDb()
      .select({ id: sharedLinks.id, tenantId: sharedLinks.tenantId })
      .from(sharedLinks)
      .where(and(eq(sharedLinks.shareId, shareId), activeExpiration()))
      .limit(1);
    return row ? { _id: row.id, tenantId: row.tenantId } : null;
  }

  /**
   * Propagates a shared link's expiration onto every ACL grant tied to it (owner + public),
   * so the permission check's active-expiration filter tracks the link. A `null` clears the
   * expiration (`SET expired_at = NULL`), mirroring the previous Mongo `$unset`.
   */
  async function setSharedLinkAclExpiration(
    resourceId: string,
    expiredAt: Date | null,
  ): Promise<void> {
    await getDb()
      .update(aclEntries)
      .set({ expiredAt })
      .where(
        and(
          eq(aclEntries.resourceType, ResourceType.SHARED_LINK),
          eq(aclEntries.resourceId, resourceId),
        ),
      );
  }

  // Return all methods
  return {
    getSharedLink,
    getSharedLinks,
    createSharedLink,
    updateSharedLink,
    deleteSharedLink,
    getSharedMessages,
    getSharedLinkFile,
    backfillSharedLinkFiles,
    deleteAllSharedLinks,
    deleteConvoSharedLink,
    getSharedLinkConversationId,
    getSharedLinkOwner,
    getSharedLinkById,
    deleteSharedLinkById,
    getSharedLinkForAccess,
    setSharedLinkAclExpiration,
  };
}

export type ShareMethods = ReturnType<typeof createShareMethods>;
