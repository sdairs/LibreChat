import { and, desc, eq, gt, ilike, isNull, lt, or, sql } from 'drizzle-orm';

import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { IChatProject, IConversation } from '~/types';

import { getDb, getInsertTenantId, stripNulls } from '~/db';
import { chatProjects, conversations } from '~/db/schema';
import logger from '~/config/winston';

export type ChatProjectSortBy = 'name' | 'createdAt' | 'lastConversationAt';
export type ChatProjectSortDirection = 'asc' | 'desc';

export type CreateChatProjectInput = {
  name: string;
  description?: string | null;
};

export type UpdateChatProjectInput = Partial<CreateChatProjectInput>;

export type ListChatProjectsOptions = {
  cursor?: string | null;
  limit?: number;
  sortBy?: ChatProjectSortBy;
  sortDirection?: ChatProjectSortDirection;
  search?: string;
};

export type ListChatProjectsResult = {
  projects: IChatProject[];
  nextCursor: string | null;
};

export type DeleteChatProjectResult = {
  deletedCount: number;
  modifiedCount: number;
};

export type AssignConversationToProjectResult = {
  conversation: IConversation;
  previousProjectId: string | null;
  projectId: string | null;
};

export interface ChatProjectMethods {
  createChatProject(user: string, input: CreateChatProjectInput): Promise<IChatProject>;
  getChatProject(user: string, projectId: string): Promise<IChatProject | null>;
  listChatProjects(
    user: string,
    options?: ListChatProjectsOptions,
  ): Promise<ListChatProjectsResult>;
  updateChatProject(
    user: string,
    projectId: string,
    input: UpdateChatProjectInput,
  ): Promise<IChatProject | null>;
  deleteChatProject(user: string, projectId: string): Promise<DeleteChatProjectResult>;
  assignConversationToProject(
    user: string,
    conversationId: string,
    projectId: string | null,
  ): Promise<AssignConversationToProjectResult | null>;
  refreshChatProjectStats(user: string, projectId: string): Promise<IChatProject | null>;
}

type ProjectCursor = {
  primary: string | null;
  id: string;
};

type ChatProjectRow = typeof chatProjects.$inferSelect;
type ConversationRow = typeof conversations.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuidString = (value: string): boolean => UUID_RE.test(value);

const VALID_SORT_FIELDS = new Set<ChatProjectSortBy>(['name', 'createdAt', 'lastConversationAt']);

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a mapped PG row (plain object with string ids) is
 * presented as the frozen client-contract type (a mongoose `Document` subtype at the type level).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/**
 * Maps a `chat_projects` row to the lean `IChatProject` read contract. `_id` is the uuid string.
 * `lastConversationAt`/`lastConversationId` are re-added after `stripNulls` because the Mongo schema
 * defaults them to `null`, so they are always present in the read contract (p2-schema §1.4/§2.4).
 */
function toChatProjectDoc(row: ChatProjectRow): IChatProject {
  const doc = stripNulls({
    _id: row.id,
    name: row.name,
    description: row.description,
    user: row.userId,
    conversationCount: row.conversationCount,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }) as Record<string, unknown>;
  doc.lastConversationAt = row.lastConversationAt;
  doc.lastConversationId = row.lastConversationId;
  return toLean<IChatProject>(doc);
}

/**
 * Maps a `conversations` row to a lean, Mongo-parity document: `settings` merged under the promoted
 * columns (normalized columns win), `id`→`_id`, `user_id`→`user`, `null`s dropped. Mirrors the
 * conversation domain's private mapper; kept local to avoid a circular import between the two files.
 */
function mapConversationRow(row: ConversationRow): Record<string, unknown> {
  const settings = (row.settings ?? {}) as Record<string, unknown>;
  return stripNulls({
    ...settings,
    _id: row.id,
    conversationId: row.conversationId,
    user: row.userId,
    title: row.title,
    endpoint: row.endpoint,
    endpointType: row.endpointType,
    model: row.model,
    agent_id: row.agentId,
    assistant_id: row.assistantId,
    spec: row.spec,
    iconURL: row.iconUrl,
    isArchived: row.isArchived,
    isTemporary: row.isTemporary,
    pinned: row.pinned,
    tags: row.tags,
    chatProjectId: row.chatProjectId,
    files: row.files,
    expiredAt: row.expiredAt,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function toConversationDoc(row: ConversationRow): IConversation {
  return toLean<IConversation>(mapConversationRow(row));
}

function normalizeSortBy(sortBy?: string): ChatProjectSortBy {
  return VALID_SORT_FIELDS.has(sortBy as ChatProjectSortBy)
    ? (sortBy as ChatProjectSortBy)
    : 'lastConversationAt';
}

function normalizeSortDirection(sortDirection?: string): ChatProjectSortDirection {
  return sortDirection === 'asc' ? 'asc' : 'desc';
}

function normalizeLimit(limit?: number): number {
  if (!Number.isFinite(limit) || !limit) {
    return 25;
  }
  return Math.min(Math.max(Math.floor(limit), 1), 100);
}

function sanitizeProjectInput(input: CreateChatProjectInput): CreateChatProjectInput {
  return {
    name: input.name.trim().slice(0, 100),
    description: input.description?.trim().slice(0, 1000) ?? '',
  };
}

/** Escapes LIKE wildcards so a search term matches literally under `ILIKE` (PG default `\` escape). */
function toLikePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function parseCursor(cursor?: string | null): ProjectCursor | null {
  if (!cursor) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString()) as ProjectCursor;
    if (!decoded.id || !isUuidString(decoded.id)) {
      return null;
    }
    return {
      primary: decoded.primary ?? null,
      id: decoded.id,
    };
  } catch {
    logger.warn('[listChatProjects] Invalid cursor format, starting from beginning');
    return null;
  }
}

function encodeCursor(project: IChatProject, sortBy: ChatProjectSortBy): string {
  let primary: string | null = null;
  if (sortBy === 'name') {
    primary = project.name;
  } else {
    const date = project[sortBy];
    primary = date instanceof Date ? date.toISOString() : null;
  }
  return Buffer.from(JSON.stringify({ primary, id: String(project._id) })).toString('base64');
}

function cursorPrimaryValue(
  primary: string | null,
  sortBy: ChatProjectSortBy,
): string | Date | null | undefined {
  if (primary == null) {
    return sortBy === 'lastConversationAt' ? null : undefined;
  }

  if (sortBy === 'name') {
    return primary;
  }

  const date = new Date(primary);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * Builds the keyset-pagination predicate for a cursor. Composite key is `(sortCol, id)`; the null
 * `lastConversationAt` bucket sorts lowest (NULLS FIRST asc / LAST desc), so once the cursor passes
 * the dated rows the null bucket is folded in explicitly (PG `<`/`>` never match NULL).
 */
function buildCursorCondition(
  cursor: ProjectCursor | null,
  sortBy: ChatProjectSortBy,
  sortDirection: ChatProjectSortDirection,
): SQL | undefined {
  if (!cursor) {
    return undefined;
  }

  const primary = cursorPrimaryValue(cursor.primary, sortBy);
  if (primary === undefined) {
    logger.warn('[listChatProjects] Invalid cursor primary value, starting from beginning');
    return undefined;
  }

  const cmp = sortDirection === 'asc' ? gt : lt;
  const idBound = cmp(chatProjects.id, cursor.id);

  if (sortBy === 'name') {
    const col = chatProjects.name;
    const value = primary as string;
    return or(cmp(col, value), and(eq(col, value), idBound)) as SQL;
  }

  if (sortBy === 'createdAt') {
    const col = chatProjects.createdAt;
    const value = primary as Date;
    return or(cmp(col, value), and(eq(col, value), idBound)) as SQL;
  }

  const col = chatProjects.lastConversationAt;
  if (primary === null) {
    if (sortDirection === 'desc') {
      return and(isNull(col), idBound) as SQL;
    }
    return or(sql`${col} IS NOT NULL`, and(isNull(col), idBound)) as SQL;
  }

  const value = primary as Date;
  const branches: SQL[] = [cmp(col, value) as SQL, and(eq(col, value), idBound) as SQL];
  if (sortDirection === 'desc') {
    branches.push(isNull(col) as SQL);
  }
  return or(...branches) as SQL;
}

/** Composite `ORDER BY` for a cursor listing, with Mongo-parity NULL ordering on the date column. */
function buildOrderBy(sortBy: ChatProjectSortBy, sortDirection: ChatProjectSortDirection): SQL[] {
  const dir = sortDirection === 'asc' ? sql`asc` : sql`desc`;
  const idOrder = sql`${chatProjects.id} ${dir}`;
  if (sortBy === 'name') {
    return [sql`${chatProjects.name} ${dir}`, idOrder];
  }
  if (sortBy === 'createdAt') {
    return [sql`${chatProjects.createdAt} ${dir}`, idOrder];
  }
  const nulls = sortDirection === 'asc' ? sql`nulls first` : sql`nulls last`;
  return [sql`${chatProjects.lastConversationAt} ${dir} ${nulls}`, idOrder];
}

/** Non-archived, retention-visible conversations belonging to a project. */
function visibleProjectConversationCondition(user: string, projectId: string): SQL {
  return and(
    eq(conversations.userId, user),
    eq(conversations.chatProjectId, projectId),
    eq(conversations.isArchived, false),
    eq(conversations.isTemporary, false),
    or(isNull(conversations.expiredAt), gt(conversations.expiredAt, new Date())),
  ) as SQL;
}

/**
 * Recomputes a project's conversation count and latest-conversation pointer from the visible
 * conversations, then persists them. Exported standalone and called from `conversation.ts`; the
 * leading store handle param is retained (unused) to keep the cross-domain seam byte-identical.
 */
export async function refreshChatProjectStatsForUser(
  _mongoose: typeof import('mongoose'),
  user: string,
  projectId: string,
): Promise<IChatProject | null> {
  if (!isUuidString(projectId)) {
    return null;
  }

  const db = getDb();
  const condition = visibleProjectConversationCondition(user, projectId);
  const [countRows, latestRows] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(conversations)
      .where(condition),
    db
      .select({
        conversationId: conversations.conversationId,
        updatedAt: conversations.updatedAt,
        createdAt: conversations.createdAt,
      })
      .from(conversations)
      .where(condition)
      .orderBy(desc(conversations.updatedAt), desc(conversations.id))
      .limit(1),
  ]);

  const conversationCount = countRows[0]?.n ?? 0;
  const latest = latestRows[0];
  const [row] = await db
    .update(chatProjects)
    .set({
      conversationCount,
      lastConversationAt: latest?.updatedAt ?? latest?.createdAt ?? null,
      lastConversationId: latest?.conversationId ?? null,
    })
    .where(and(eq(chatProjects.id, projectId), eq(chatProjects.userId, user)))
    .returning();

  return row ? toChatProjectDoc(row) : null;
}

/**
 * Fast-path stat bump used on a new conversation save: sets the latest-conversation pointer and
 * optionally increments the count. Exported standalone and called from `conversation.ts`; the
 * leading store handle param is retained (unused) to keep the cross-domain seam byte-identical.
 */
export async function updateChatProjectLastConversationForUser(
  _mongoose: typeof import('mongoose'),
  user: string,
  projectId: string,
  conversation: Pick<IConversation, 'conversationId' | 'createdAt' | 'updatedAt'>,
  incrementCount = false,
): Promise<void> {
  if (!isUuidString(projectId) || !conversation.conversationId) {
    return;
  }

  const lastConversationAt = conversation.updatedAt ?? conversation.createdAt ?? new Date();
  const set: PgUpdateSetSource<typeof chatProjects> = {
    lastConversationAt,
    lastConversationId: conversation.conversationId,
  };
  if (incrementCount) {
    set.conversationCount = sql`${chatProjects.conversationCount} + 1`;
  }

  await getDb()
    .update(chatProjects)
    .set(set)
    .where(and(eq(chatProjects.id, projectId), eq(chatProjects.userId, user)));
}

export function createChatProjectMethods(_mongoose: typeof import('mongoose')): ChatProjectMethods {
  async function createChatProject(
    user: string,
    input: CreateChatProjectInput,
  ): Promise<IChatProject> {
    const sanitized = sanitizeProjectInput(input);
    if (!sanitized.name) {
      throw new Error('Project name is required');
    }

    const [row] = await getDb()
      .insert(chatProjects)
      .values({
        name: sanitized.name,
        description: sanitized.description ?? '',
        userId: user,
        conversationCount: 0,
        lastConversationAt: null,
        lastConversationId: null,
        tenantId: getInsertTenantId(),
      })
      .returning();
    return toChatProjectDoc(row);
  }

  async function getChatProject(user: string, projectId: string): Promise<IChatProject | null> {
    if (!isUuidString(projectId)) {
      return null;
    }

    const [row] = await getDb()
      .select()
      .from(chatProjects)
      .where(and(eq(chatProjects.id, projectId), eq(chatProjects.userId, user)))
      .limit(1);
    return row ? toChatProjectDoc(row) : null;
  }

  async function listChatProjects(
    user: string,
    options: ListChatProjectsOptions = {},
  ): Promise<ListChatProjectsResult> {
    const limit = normalizeLimit(options.limit);
    const sortBy = normalizeSortBy(options.sortBy);
    const sortDirection = normalizeSortDirection(options.sortDirection);

    const conditions: SQL[] = [eq(chatProjects.userId, user)];
    if (options.search?.trim()) {
      conditions.push(ilike(chatProjects.name, toLikePattern(options.search.trim())));
    }
    const cursorCondition = buildCursorCondition(
      parseCursor(options.cursor),
      sortBy,
      sortDirection,
    );
    if (cursorCondition) {
      conditions.push(cursorCondition);
    }

    const rows = await getDb()
      .select()
      .from(chatProjects)
      .where(and(...conditions))
      .orderBy(...buildOrderBy(sortBy, sortDirection))
      .limit(limit + 1);

    const projects = rows.map(toChatProjectDoc);
    let nextCursor: string | null = null;
    if (projects.length > limit) {
      projects.pop();
      const lastProject = projects[projects.length - 1];
      if (lastProject) {
        nextCursor = encodeCursor(lastProject, sortBy);
      }
    }

    return { projects, nextCursor };
  }

  async function updateChatProject(
    user: string,
    projectId: string,
    input: UpdateChatProjectInput,
  ): Promise<IChatProject | null> {
    if (!isUuidString(projectId)) {
      return null;
    }

    const set: Partial<typeof chatProjects.$inferInsert> = {};
    if (typeof input.name === 'string') {
      const name = input.name.trim().slice(0, 100);
      if (!name) {
        throw new Error('Project name is required');
      }
      set.name = name;
    }
    if (input.description !== undefined) {
      set.description = input.description?.trim().slice(0, 1000) ?? '';
    }

    if (Object.keys(set).length === 0) {
      return getChatProject(user, projectId);
    }

    const [row] = await getDb()
      .update(chatProjects)
      .set(set)
      .where(and(eq(chatProjects.id, projectId), eq(chatProjects.userId, user)))
      .returning();
    return row ? toChatProjectDoc(row) : null;
  }

  async function deleteChatProject(
    user: string,
    projectId: string,
  ): Promise<DeleteChatProjectResult> {
    if (!isUuidString(projectId)) {
      return { deletedCount: 0, modifiedCount: 0 };
    }

    const db = getDb();
    const [project] = await db
      .select({ id: chatProjects.id })
      .from(chatProjects)
      .where(and(eq(chatProjects.id, projectId), eq(chatProjects.userId, user)))
      .limit(1);
    if (!project) {
      return { deletedCount: 0, modifiedCount: 0 };
    }

    const conversationResult = await db
      .update(conversations)
      .set({ chatProjectId: null })
      .where(and(eq(conversations.userId, user), eq(conversations.chatProjectId, projectId)));
    const deleteResult = await db
      .delete(chatProjects)
      .where(and(eq(chatProjects.id, projectId), eq(chatProjects.userId, user)));

    return {
      deletedCount: deleteResult.rowCount ?? 0,
      modifiedCount: conversationResult.rowCount ?? 0,
    };
  }

  async function assignConversationToProject(
    user: string,
    conversationId: string,
    projectId: string | null,
  ): Promise<AssignConversationToProjectResult | null> {
    const db = getDb();
    if (!isUuidString(conversationId)) {
      return null;
    }

    const [conversation] = await db
      .select({ chatProjectId: conversations.chatProjectId })
      .from(conversations)
      .where(and(eq(conversations.userId, user), eq(conversations.conversationId, conversationId)))
      .limit(1);
    if (!conversation) {
      return null;
    }

    const normalizedProjectId = projectId || null;
    if (normalizedProjectId) {
      if (!isUuidString(normalizedProjectId)) {
        throw new Error('Project not found');
      }
      const [project] = await db
        .select({ id: chatProjects.id })
        .from(chatProjects)
        .where(and(eq(chatProjects.id, normalizedProjectId), eq(chatProjects.userId, user)))
        .limit(1);
      if (!project) {
        throw new Error('Project not found');
      }
    }

    const previousProjectId = conversation.chatProjectId ?? null;
    const [updatedRow] = await db
      .update(conversations)
      .set({ chatProjectId: normalizedProjectId })
      .where(and(eq(conversations.userId, user), eq(conversations.conversationId, conversationId)))
      .returning();
    if (!updatedRow) {
      return null;
    }

    const projectIds = new Set(
      [previousProjectId, normalizedProjectId].filter((id): id is string => Boolean(id)),
    );
    await Promise.all(
      [...projectIds].map((id) => refreshChatProjectStatsForUser(_mongoose, user, id)),
    );

    return {
      conversation: toConversationDoc(updatedRow),
      previousProjectId,
      projectId: normalizedProjectId,
    };
  }

  async function refreshChatProjectStats(
    user: string,
    projectId: string,
  ): Promise<IChatProject | null> {
    return refreshChatProjectStatsForUser(_mongoose, user, projectId);
  }

  return {
    createChatProject,
    getChatProject,
    listChatProjects,
    updateChatProject,
    deleteChatProject,
    assignConversationToProject,
    refreshChatProjectStats,
  };
}
