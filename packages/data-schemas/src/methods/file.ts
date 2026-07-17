import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { EToolResources, FileContext } from 'librechat-data-provider';

import type { AnyPgColumn, PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { FilterQuery, SortOrder } from 'mongoose';
import type { SQL } from 'drizzle-orm';
import type { IMongoFile } from '~/types/file';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { files } from '~/db/schema';
import logger from '../config/winston';

export type FileOwnerScope = {
  userId: string;
  tenantId?: string | null;
};

type FileRow = typeof files.$inferSelect;
type FileInsert = typeof files.$inferInsert;

/** Select fields for query projection - 0 to exclude, 1 to include (Mongo-parity). */
type SelectProjection = Record<string, 0 | 1>;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a mapped PG row (plain object with string ids) is
 * presented as the frozen client-contract type (a mongoose `Document` subtype at the type level).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/**
 * Contract field → column setter for a `files` write payload. Each setter carries its own cast so
 * the partition stays type-safe without `any`. Identity/derived keys (`_id`, `__v`, `id`) are not
 * present and are simply skipped by {@link mapWritableColumns}.
 */
const FILE_COLUMN_SETTERS: Record<string, (c: Partial<FileInsert>, value: unknown) => void> = {
  user: (c, v) => {
    c.userId = String(v);
  },
  file_id: (c, v) => {
    c.fileId = v as string;
  },
  conversationId: (c, v) => {
    c.conversationId = v as string | null;
  },
  messageId: (c, v) => {
    c.messageId = v as string | null;
  },
  temp_file_id: (c, v) => {
    c.tempFileId = v as string | null;
  },
  bytes: (c, v) => {
    c.bytes = v as number;
  },
  filename: (c, v) => {
    c.filename = v as string;
  },
  filepath: (c, v) => {
    c.filepath = v as string;
  },
  storageKey: (c, v) => {
    c.storageKey = v as string | null;
  },
  storageRegion: (c, v) => {
    c.storageRegion = v as string | null;
  },
  object: (c, v) => {
    c.object = v as string;
  },
  embedded: (c, v) => {
    c.embedded = v as boolean | null;
  },
  type: (c, v) => {
    c.type = v as string;
  },
  text: (c, v) => {
    c.text = v as string | null;
  },
  textFormat: (c, v) => {
    c.textFormat = v as string | null;
  },
  status: (c, v) => {
    c.status = v as string | null;
  },
  previewError: (c, v) => {
    c.previewError = v as string | null;
  },
  previewRevision: (c, v) => {
    c.previewRevision = v as string | null;
  },
  context: (c, v) => {
    c.context = v as string | null;
  },
  usage: (c, v) => {
    c.usage = v as number;
  },
  source: (c, v) => {
    c.source = v as string;
  },
  model: (c, v) => {
    c.model = v as string | null;
  },
  width: (c, v) => {
    c.width = v as number | null;
  },
  height: (c, v) => {
    c.height = v as number | null;
  },
  metadata: (c, v) => {
    c.metadata = v as FileInsert['metadata'];
  },
  expiresAt: (c, v) => {
    c.expiresAt = v as Date | null;
  },
  expiredAt: (c, v) => {
    c.expiredAt = v as Date | null;
  },
  createdAt: (c, v) => {
    c.createdAt = v as Date;
  },
  updatedAt: (c, v) => {
    c.updatedAt = v as Date;
  },
};

/** Partitions a save payload into promoted `files` column values (unknown keys are dropped). */
function mapWritableColumns(data: Record<string, unknown>): Partial<FileInsert> {
  const columns: Partial<FileInsert> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) {
      continue;
    }
    const setter = FILE_COLUMN_SETTERS[key];
    if (setter) {
      setter(columns, value);
    }
  }
  return columns;
}

/** Filter key → `files` column, for translating the Mongo-shaped filters callers still pass. */
const FILE_FILTER_COLUMNS: Record<string, AnyPgColumn> = {
  file_id: files.fileId,
  user: files.userId,
  tenantId: files.tenantId,
  conversationId: files.conversationId,
  messageId: files.messageId,
  context: files.context,
  embedded: files.embedded,
  text: files.text,
  filepath: files.filepath,
  filename: files.filename,
  status: files.status,
  height: files.height,
  width: files.width,
  source: files.source,
  type: files.type,
  previewRevision: files.previewRevision,
  usage: files.usage,
};

/** Sort key → `files` column for the (rarely non-default) sort options callers pass to `getFiles`. */
const FILE_SORT_COLUMNS: Record<string, AnyPgColumn> = {
  updatedAt: files.updatedAt,
  createdAt: files.createdAt,
  expiredAt: files.expiredAt,
};

/** True for a Mongo operator/`$exists`-style object (not a scalar, array, or `Date`). */
function isOperatorObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

/** Translates one filter entry (`col` + Mongo value/operator) into a Drizzle condition. */
function columnCondition(col: AnyPgColumn, value: unknown): SQL | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (isOperatorObject(value)) {
    if ('$in' in value) {
      return inArray(col, value.$in as unknown[]);
    }
    if ('$exists' in value) {
      return value.$exists ? isNotNull(col) : isNull(col);
    }
    if ('$ne' in value) {
      return value.$ne === null ? isNotNull(col) : sql`${col} is distinct from ${value.$ne}`;
    }
    return undefined;
  }
  return eq(col, value as string | number | boolean | Date);
}

/** Builds a WHERE condition from a Mongo-shaped `files` filter (equality, `$in`, `$ne`, `$exists`, `$or`). */
function buildFileConditions(filter?: FilterQuery<IMongoFile> | null): SQL | undefined {
  if (!filter) {
    return undefined;
  }
  const conds: SQL[] = [];
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' && Array.isArray(value)) {
      const sub = value
        .map((f) => buildFileConditions(f as FilterQuery<IMongoFile>))
        .filter((c): c is SQL => c != null);
      if (sub.length > 0) {
        conds.push(or(...sub) as SQL);
      }
      continue;
    }
    const col = FILE_FILTER_COLUMNS[key];
    if (!col) {
      continue;
    }
    const cond = columnCondition(col, value);
    if (cond) {
      conds.push(cond);
    }
  }
  if (conds.length === 0) {
    return undefined;
  }
  return and(...conds) as SQL;
}

/** Builds the ORDER BY list from Mongo sort options (defaults to `updated_at DESC`). */
function orderFromSort(sort?: Record<string, SortOrder> | null): SQL[] {
  const order: SQL[] = [];
  for (const [key, dir] of Object.entries(sort ?? {})) {
    const col = FILE_SORT_COLUMNS[key];
    if (!col) {
      continue;
    }
    const descending = dir === -1 || dir === 'desc' || dir === 'descending';
    order.push(descending ? desc(col) : asc(col));
  }
  if (order.length === 0) {
    order.push(desc(files.updatedAt));
  }
  return order;
}

/** Maps a `files` row to a lean, Mongo-parity document: `id`→`_id`, `user_id`→`user`, nulls dropped. */
function toFileDoc(row: FileRow): IMongoFile {
  return toLean<IMongoFile>(
    stripNulls({
      _id: row.id,
      user: row.userId,
      conversationId: row.conversationId,
      messageId: row.messageId,
      file_id: row.fileId,
      temp_file_id: row.tempFileId,
      bytes: row.bytes,
      filename: row.filename,
      filepath: row.filepath,
      storageKey: row.storageKey,
      storageRegion: row.storageRegion,
      object: row.object,
      embedded: row.embedded,
      type: row.type,
      text: row.text,
      textFormat: row.textFormat,
      status: row.status,
      previewError: row.previewError,
      previewRevision: row.previewRevision,
      context: row.context,
      usage: row.usage,
      source: row.source,
      model: row.model,
      width: row.width,
      height: row.height,
      metadata: row.metadata,
      expiresAt: row.expiresAt,
      expiredAt: row.expiredAt,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/**
 * Applies a Mongo projection to a mapped doc. `null`/`undefined` excludes `text` (P0 default);
 * `{}` keeps all fields; an inclusion projection keeps only the named fields plus `_id`; an
 * exclusion projection drops the named fields.
 */
function projectDoc(doc: IMongoFile, selectFields?: SelectProjection | string | null): IMongoFile {
  const projection: SelectProjection = selectFields == null ? { text: 0 } : {};
  if (selectFields != null && typeof selectFields !== 'string') {
    Object.assign(projection, selectFields);
  }
  const entries = Object.entries(projection);
  if (entries.length === 0) {
    return doc;
  }
  const record = doc as unknown as Record<string, unknown>;
  const includes = entries.filter(([, v]) => v === 1).map(([k]) => k);
  if (includes.length > 0) {
    const kept: Record<string, unknown> = {};
    for (const key of ['_id', ...includes]) {
      if (key in record) {
        kept[key] = record[key];
      }
    }
    return toLean<IMongoFile>(kept);
  }
  for (const [key, value] of entries) {
    if (value === 0) {
      delete record[key];
    }
  }
  return doc;
}

/** `context IS DISTINCT FROM 'execute_code'` — Mongo `$ne` parity (matches rows where context is null). */
function contextNotExecuteCode(): SQL {
  return sql`${files.context} is distinct from ${FileContext.execute_code}`;
}

/** `metadata->'codeEnvRef' IS NOT NULL` — Mongo `'metadata.codeEnvRef': { $exists: true }` parity. */
function hasCodeEnvRef(): SQL {
  return sql`${files.metadata} -> 'codeEnvRef' is not null`;
}

/** Appends the authenticated owner (and tenant) scope to a condition list. */
function applyOwnerScope(conds: SQL[], ownerScope?: FileOwnerScope): void {
  if (!ownerScope) {
    return;
  }
  conds.push(eq(files.userId, ownerScope.userId));
  if (ownerScope.tenantId) {
    conds.push(eq(files.tenantId, ownerScope.tenantId));
  }
}

/** Factory function that returns the Postgres-backed file methods. */
export function createFileMethods(_mongoose: typeof import('mongoose')): {
  findFileById: (file_id: string, options?: FilterQuery<IMongoFile>) => Promise<IMongoFile | null>;
  getFiles: (
    filter: FilterQuery<IMongoFile>,
    _sortOptions?: Record<string, SortOrder> | null,
    selectFields?: Record<string, 0 | 1> | string | null,
  ) => Promise<IMongoFile[] | null>;
  getExpiredFiles: (limit?: number, now?: Date) => Promise<IMongoFile[]>;
  getToolFilesByIds: (
    fileIds: string[],
    toolResourceSet?: Set<EToolResources>,
    ownerScope?: FileOwnerScope,
  ) => Promise<IMongoFile[]>;
  getCodeGeneratedFiles: (
    conversationId: string,
    threadFileIds?: string[],
    ownerScope?: FileOwnerScope,
  ) => Promise<IMongoFile[]>;
  getUserCodeFiles: (fileIds: string[], ownerScope: FileOwnerScope) => Promise<IMongoFile[]>;
  claimCodeFile: (data: {
    filename: string;
    conversationId: string;
    file_id: string;
    user: string;
    tenantId?: string | null;
  }) => Promise<IMongoFile>;
  createFile: (data: Partial<IMongoFile>, disableTTL?: boolean) => Promise<IMongoFile | null>;
  updateFile: (
    data: Partial<IMongoFile> & { file_id: string },
    extraFilter?: FilterQuery<IMongoFile>,
  ) => Promise<IMongoFile | null>;
  updateFileUsage: (data: {
    file_id: string;
    inc?: number;
    user?: string;
    tenantId?: string | null;
  }) => Promise<IMongoFile | null>;
  deleteFile: (file_id: string) => Promise<IMongoFile | null>;
  deleteFiles: (file_ids: string[], user?: string) => Promise<{ deletedCount?: number }>;
  deleteFileByFilter: (filter: FilterQuery<IMongoFile>) => Promise<IMongoFile | null>;
  batchUpdateFiles: (
    updates: Array<{
      file_id: string;
      filepath: string;
      storageKey?: string;
      storageRegion?: string;
    }>,
  ) => Promise<void>;
  updateFilesUsage: (
    files: Array<{ file_id: string }>,
    fileIds?: string[],
    options?: { user?: string; tenantId?: string | null },
  ) => Promise<IMongoFile[]>;
  sweepOrphanedPreviews: (maxAgeMs?: number) => Promise<number>;
} {
  /**
   * Finds a file by its file_id with additional equality query options.
   * @param file_id - The unique identifier of the file
   * @param options - Extra equality conditions merged into the query
   * @returns A promise that resolves to the file document or null
   */
  async function findFileById(
    file_id: string,
    options: FilterQuery<IMongoFile> = {},
  ): Promise<IMongoFile | null> {
    const extra = buildFileConditions(options);
    const where = extra ? and(eq(files.fileId, file_id), extra) : eq(files.fileId, file_id);
    const rows = await getDb().select().from(files).where(where).limit(1);
    return rows.length ? toFileDoc(rows[0]) : null;
  }

  /**
   * Retrieves files matching a given filter, sorted by the most recently updated.
   * @param filter - The filter criteria to apply
   * @param _sortOptions - Optional sort parameters
   * @param selectFields - Fields to include/exclude. Defaults to excluding the 'text' field
   * @returns A promise that resolves to an array of file documents
   */
  async function getFiles(
    filter: FilterQuery<IMongoFile>,
    _sortOptions?: Record<string, SortOrder> | null,
    selectFields?: string | Record<string, 0 | 1> | null | undefined,
  ): Promise<IMongoFile[] | null> {
    const where = buildFileConditions(filter);
    const order = orderFromSort(_sortOptions ?? { updatedAt: -1 });
    const query = getDb().select().from(files);
    const rows = await (where ? query.where(where) : query).orderBy(...order);
    return rows.map((row) => projectDoc(toFileDoc(row), selectFields ?? null));
  }

  async function getExpiredFiles(limit = 100, now: Date = new Date()): Promise<IMongoFile[]> {
    const rows = await getDb()
      .select()
      .from(files)
      .where(and(isNotNull(files.expiredAt), lte(files.expiredAt, now)))
      .orderBy(asc(files.expiredAt))
      .limit(limit);
    return rows.map(toFileDoc);
  }

  /**
   * Retrieves tool files (files that are embedded or have text context) from an array of file IDs.
   * Note: execute_code files are handled separately by getCodeGeneratedFiles.
   * @param fileIds - Array of file_id strings to search for
   * @param toolResourceSet - Optional filter for tool resources
   * @param ownerScope - Authenticated owner scope used to constrain historical refs
   * @returns Files that match the criteria
   */
  async function getToolFilesByIds(
    fileIds: string[],
    toolResourceSet?: Set<EToolResources>,
    ownerScope?: FileOwnerScope,
  ): Promise<IMongoFile[]> {
    if (!fileIds || !fileIds.length || !toolResourceSet?.size) {
      return [];
    }

    try {
      const orConds: SQL[] = [];
      if (toolResourceSet.has(EToolResources.context)) {
        orConds.push(and(isNotNull(files.text), eq(files.context, FileContext.agents)) as SQL);
      }
      if (toolResourceSet.has(EToolResources.file_search)) {
        orConds.push(eq(files.embedded, true));
      }
      if (orConds.length === 0) {
        return [];
      }

      const conds: SQL[] = [
        inArray(files.fileId, fileIds),
        contextNotExecuteCode(),
        or(...orConds) as SQL,
      ];
      applyOwnerScope(conds, ownerScope);

      const rows = await getDb()
        .select()
        .from(files)
        .where(and(...conds))
        .orderBy(desc(files.updatedAt));
      return rows.map((row) => projectDoc(toFileDoc(row), { text: 0 }));
    } catch (error) {
      logger.error('[getToolFilesByIds] Error retrieving tool files:', error);
      throw new Error('Error retrieving tool files');
    }
  }

  /**
   * Retrieves files generated by code execution for a given conversation, filtered to those
   * referenced by the current thread (`file_id IN threadFileIds`). See the extensive rationale on
   * the original method: filtering by thread file ids (not the record's own `messageId`) reaches
   * a code-output file regardless of which sibling branch first created it.
   * @param conversationId - The conversation ID to search for
   * @param threadFileIds - file_ids referenced by messages in the current thread
   * @param ownerScope - Authenticated owner scope used to constrain historical refs
   * @returns Code-generated files referenced by the current thread
   */
  async function getCodeGeneratedFiles(
    conversationId: string,
    threadFileIds?: string[],
    ownerScope?: FileOwnerScope,
  ): Promise<IMongoFile[]> {
    if (!conversationId) {
      return [];
    }
    if (!threadFileIds || threadFileIds.length === 0) {
      return [];
    }

    try {
      const conds: SQL[] = [
        eq(files.conversationId, conversationId),
        eq(files.context, FileContext.execute_code),
        inArray(files.fileId, threadFileIds),
        hasCodeEnvRef(),
      ];
      applyOwnerScope(conds, ownerScope);

      const rows = await getDb()
        .select()
        .from(files)
        .where(and(...conds))
        .orderBy(asc(files.createdAt));
      return rows.map((row) => projectDoc(toFileDoc(row), { text: 0 }));
    } catch (error) {
      logger.error('[getCodeGeneratedFiles] Error retrieving code generated files:', error);
      return [];
    }
  }

  /**
   * Retrieves user-uploaded execute_code files (not code-generated) by their file IDs.
   * These have `metadata.codeEnvRef` but a context other than execute_code.
   * @param fileIds - Array of file IDs to fetch (from message.files in the thread)
   * @param ownerScope - Authenticated owner scope used to constrain historical refs
   * @returns User-uploaded execute_code files
   */
  async function getUserCodeFiles(
    fileIds: string[],
    ownerScope: FileOwnerScope,
  ): Promise<IMongoFile[]> {
    if (!fileIds || fileIds.length === 0) {
      return [];
    }

    try {
      const conds: SQL[] = [
        inArray(files.fileId, fileIds),
        contextNotExecuteCode(),
        hasCodeEnvRef(),
      ];
      applyOwnerScope(conds, ownerScope);

      const rows = await getDb()
        .select()
        .from(files)
        .where(and(...conds))
        .orderBy(asc(files.createdAt));
      return rows.map((row) => projectDoc(toFileDoc(row), { text: 0 }));
    } catch (error) {
      logger.error('[getUserCodeFiles] Error retrieving user code files:', error);
      return [];
    }
  }

  /**
   * Atomically claims a file_id for a code-execution output by its compound key. Uses
   * `INSERT … ON CONFLICT DO NOTHING` on the `execute_code` partial-unique index so concurrent
   * calls for the same `(filename, conversationId, tenant)` converge on a single record. The claim
   * row is a placeholder: the required NOT NULL columns (`bytes`, `filepath`, `type`) are seeded
   * empty and overwritten by the finalizing `createFile` upsert. Tenant scope comes from the active
   * context (RLS), not the vestigial `tenantId` argument.
   */
  async function claimCodeFile(data: {
    filename: string;
    conversationId: string;
    file_id: string;
    user: string;
    tenantId?: string | null;
  }): Promise<IMongoFile> {
    const tenantId = getInsertTenantId();
    const inserted = await getDb()
      .insert(files)
      .values({
        id: newId(),
        fileId: data.file_id,
        userId: String(data.user),
        filename: data.filename,
        conversationId: data.conversationId,
        context: FileContext.execute_code,
        bytes: 0,
        filepath: '',
        type: '',
        tenantId,
      })
      .onConflictDoNothing({
        target: [files.filename, files.conversationId, files.context, files.tenantId],
        where: sql`context = 'execute_code'`,
      })
      .returning();

    if (inserted.length) {
      return toFileDoc(inserted[0]);
    }

    const existing = await getDb()
      .select()
      .from(files)
      .where(
        and(
          eq(files.filename, data.filename),
          eq(files.conversationId, data.conversationId),
          eq(files.context, FileContext.execute_code),
          eq(files.tenantId, tenantId),
        ),
      )
      .limit(1);
    if (!existing.length) {
      throw new Error(
        `[claimCodeFile] Failed to claim file "${data.filename}" for conversation ${data.conversationId}`,
      );
    }
    return toFileDoc(existing[0]);
  }

  /**
   * Creates (or upserts by `file_id`) a file with a 1-hour TTL. `disableTTL` omits the TTL.
   * @param data - The file data; must contain `file_id` and `user`
   * @param disableTTL - Whether to disable the TTL
   * @returns A promise that resolves to the created/updated file document
   */
  async function createFile(
    data: Partial<IMongoFile>,
    disableTTL?: boolean,
  ): Promise<IMongoFile | null> {
    const columns = mapWritableColumns(data as Record<string, unknown>);
    if (!disableTTL) {
      columns.expiresAt = new Date(Date.now() + 3600 * 1000);
    }

    const insertValues: FileInsert = {
      ...columns,
      id: newId(),
      tenantId: getInsertTenantId(),
    } as FileInsert;

    const updateSet: PgUpdateSetSource<typeof files> = { ...columns };
    if (columns.updatedAt === undefined) {
      updateSet.updatedAt = new Date();
    }

    const rows = await getDb()
      .insert(files)
      .values(insertValues)
      .onConflictDoUpdate({ target: [files.fileId, files.tenantId], set: updateSet })
      .returning();
    return rows.length ? toFileDoc(rows[0]) : null;
  }

  /**
   * Updates a file identified by file_id with new data and removes the TTL. When `extraFilter` is
   * provided the update is conditional — it commits only if the row still matches, returning `null`
   * otherwise (guards a stale deferred-preview render from clobbering a newer turn's record).
   * @param data - The data to update; must contain file_id
   * @param extraFilter - Optional extra equality filter merged into the query
   * @returns The updated document, or null if the conditional filter excluded it
   */
  async function updateFile(
    data: Partial<IMongoFile> & { file_id: string },
    extraFilter?: FilterQuery<IMongoFile>,
  ): Promise<IMongoFile | null> {
    const { file_id, ...update } = data;
    const setValues: PgUpdateSetSource<typeof files> = {
      ...mapWritableColumns(update as Record<string, unknown>),
      expiresAt: null,
    };
    if (setValues.updatedAt === undefined) {
      setValues.updatedAt = new Date();
    }

    const extra = extraFilter ? buildFileConditions(extraFilter) : undefined;
    const where = extra ? and(eq(files.fileId, file_id), extra) : eq(files.fileId, file_id);

    const rows = await getDb().update(files).set(setValues).where(where).returning();
    return rows.length ? toFileDoc(rows[0]) : null;
  }

  /**
   * Increments the usage of a file identified by file_id and clears its TTL metadata. Owner scoping
   * is fail-closed: mismatches leave usage and TTL metadata unchanged.
   * @param data - Must contain file_id; optional increment, user, and tenant scope
   * @returns The updated document, or null when the owner filter excluded the row
   */
  async function updateFileUsage(data: {
    file_id: string;
    inc?: number;
    user?: string;
    tenantId?: string | null;
  }): Promise<IMongoFile | null> {
    const { file_id, inc = 1, user, tenantId } = data;
    const conds: SQL[] = [eq(files.fileId, file_id)];
    if (user) {
      conds.push(eq(files.userId, String(user)));
      if (tenantId) {
        conds.push(eq(files.tenantId, tenantId));
      }
    }

    const rows = await getDb()
      .update(files)
      .set({
        usage: sql`${files.usage} + ${inc}`,
        expiresAt: null,
        tempFileId: null,
        updatedAt: new Date(),
      })
      .where(and(...conds))
      .returning();
    return rows.length ? toFileDoc(rows[0]) : null;
  }

  /**
   * Deletes a file identified by file_id.
   * @param file_id - The unique identifier of the file to delete
   * @returns The deleted file document or null
   */
  async function deleteFile(file_id: string): Promise<IMongoFile | null> {
    const rows = await getDb().delete(files).where(eq(files.fileId, file_id)).returning();
    return rows.length ? toFileDoc(rows[0]) : null;
  }

  /**
   * Deletes a single file identified by a filter (Mongo `findOneAndDelete` parity — one row).
   * @param filter - The filter criteria to apply
   * @returns The deleted file document or null
   */
  async function deleteFileByFilter(filter: FilterQuery<IMongoFile>): Promise<IMongoFile | null> {
    const where = buildFileConditions(filter);
    if (!where) {
      return null;
    }
    const match = await getDb().select({ id: files.id }).from(files).where(where).limit(1);
    if (!match.length) {
      return null;
    }
    const rows = await getDb().delete(files).where(eq(files.id, match[0].id)).returning();
    return rows.length ? toFileDoc(rows[0]) : null;
  }

  /**
   * Deletes multiple files identified by an array of file_ids, or (Mongo-parity) every file owned
   * by `user` when `user` is provided — in which case `file_ids` is ignored.
   * @param file_ids - The file_ids to delete
   * @param user - Optional user ID to delete all files for
   * @returns The number of deleted rows
   */
  async function deleteFiles(
    file_ids: string[],
    user?: string,
  ): Promise<{ deletedCount?: number }> {
    const where = user ? eq(files.userId, String(user)) : inArray(files.fileId, file_ids);
    const rows = await getDb().delete(files).where(where).returning({ id: files.id });
    return { deletedCount: rows.length };
  }

  /**
   * Batch updates files with new signed URLs / storage metadata.
   * @param updates - Array of `{ file_id, filepath, storageKey?, storageRegion? }`
   */
  async function batchUpdateFiles(
    updates: Array<{
      file_id: string;
      filepath: string;
      storageKey?: string;
      storageRegion?: string;
    }>,
  ): Promise<void> {
    if (!updates || updates.length === 0) {
      return;
    }

    let modifiedCount = 0;
    for (const update of updates) {
      const setValues: PgUpdateSetSource<typeof files> = { filepath: update.filepath };
      if (update.storageKey) {
        setValues.storageKey = update.storageKey;
      }
      if (update.storageRegion) {
        setValues.storageRegion = update.storageRegion;
      }
      const rows = await getDb()
        .update(files)
        .set(setValues)
        .where(eq(files.fileId, update.file_id))
        .returning({ id: files.id });
      modifiedCount += rows.length;
    }
    logger.info(`Updated ${modifiedCount} files with new S3 URLs`);
  }

  /**
   * Updates usage tracking for multiple files (deduped across `files` and `fileIds`).
   * @param files - Array of file objects to process
   * @param fileIds - Optional array of file IDs to process
   * @param options - Owner scope shared across the batch
   * @returns Array of updated file documents (nulls filtered out)
   */
  async function updateFilesUsage(
    filesToUpdate: Array<{ file_id: string }>,
    fileIds?: string[],
    options?: { user?: string; tenantId?: string | null },
  ): Promise<IMongoFile[]> {
    const promises: Promise<IMongoFile | null>[] = [];
    const seen = new Set<string>();
    const user = options?.user;
    const tenantId = options?.tenantId;

    for (const file of filesToUpdate) {
      const { file_id } = file;
      if (seen.has(file_id)) {
        continue;
      }
      seen.add(file_id);
      promises.push(updateFileUsage({ file_id, user, tenantId }));
    }

    if (!fileIds) {
      const results = await Promise.all(promises);
      return results.filter((result): result is IMongoFile => result != null);
    }

    for (const file_id of fileIds) {
      if (seen.has(file_id)) {
        continue;
      }
      seen.add(file_id);
      promises.push(updateFileUsage({ file_id, user, tenantId }));
    }

    const results = await Promise.all(promises);
    return results.filter((result): result is IMongoFile => result != null);
  }

  /**
   * Marks stale `status: 'pending'` file records as `'failed'` with `previewError: 'orphaned'`.
   * Recovers records left pending by a backend restart mid-render.
   * @param maxAgeMs - Cutoff in ms; records whose `updatedAt` is older than `now - maxAgeMs` are
   *   marked failed. Defaults to 5 minutes.
   * @returns Number of records updated.
   */
  async function sweepOrphanedPreviews(maxAgeMs: number = 5 * 60 * 1000): Promise<number> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    const rows = await getDb()
      .update(files)
      .set({ status: 'failed', previewError: 'orphaned' })
      .where(and(eq(files.status, 'pending'), lt(files.updatedAt, cutoff)))
      .returning({ id: files.id });
    if (rows.length > 0) {
      logger.info(
        `[sweepOrphanedPreviews] Marked ${rows.length} stale 'pending' files as 'failed' (cutoff: ${cutoff.toISOString()})`,
      );
    }
    return rows.length;
  }

  return {
    findFileById,
    getFiles,
    getExpiredFiles,
    getToolFilesByIds,
    getCodeGeneratedFiles,
    getUserCodeFiles,
    claimCodeFile,
    createFile,
    updateFile,
    updateFileUsage,
    deleteFile,
    deleteFiles,
    deleteFileByFilter,
    batchUpdateFiles,
    updateFilesUsage,
    sweepOrphanedPreviews,
  };
}

export type FileMethods = ReturnType<typeof createFileMethods>;
