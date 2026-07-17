import { and, asc, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { ResourceType, SystemCategories } from 'librechat-data-provider';

import type { SQL } from 'drizzle-orm';
import type { Types } from 'mongoose';
import type { IPrompt, IPromptGroupDocument } from '~/types';

import { getDb, getInsertTenantId, newId, stripNulls, withTransaction } from '~/db';
import { aclEntries, promptGroups, prompts } from '~/db/schema';
import { isUuidString } from '~/utils/uuid';
import logger from '~/config/winston';

type PromptRow = typeof prompts.$inferSelect;
type PromptInsert = typeof prompts.$inferInsert;
type PromptGroupRow = typeof promptGroups.$inferSelect;
type PromptGroupInsert = typeof promptGroups.$inferInsert;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a mapped PG row (plain object with string ids) is
 * presented as the frozen client-contract type. `_id` contract fields carry uuid strings.
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `prompts` row to a lean, Mongo-parity document (`id`→`_id` uuid string, nulls dropped). */
function toPromptDoc(row: PromptRow): Record<string, unknown> {
  return stripNulls({
    _id: row.id,
    groupId: row.groupId,
    author: row.author,
    prompt: row.prompt,
    type: row.type,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Maps a `prompt_groups` row to a lean, Mongo-parity document (`id`→`_id`, `author` as string). */
function toPromptGroupDoc(row: PromptGroupRow): Record<string, unknown> {
  return stripNulls({
    _id: row.id,
    name: row.name,
    numberOfGenerations: row.numberOfGenerations,
    oneliner: row.oneliner,
    category: row.category,
    productionId: row.productionId,
    author: row.author,
    authorName: row.authorName,
    command: row.command,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Partition a create payload's group fields into `prompt_groups` column values. */
function mapGroupPayload(group: Record<string, unknown>): Partial<PromptGroupInsert> {
  const cols: Partial<PromptGroupInsert> = {};
  if (typeof group.name === 'string') {
    cols.name = group.name;
  }
  if (typeof group.oneliner === 'string') {
    cols.oneliner = group.oneliner;
  }
  if (typeof group.category === 'string') {
    cols.category = group.category;
  }
  if (group.command != null) {
    cols.command = String(group.command);
  }
  if (typeof group.numberOfGenerations === 'number') {
    cols.numberOfGenerations = group.numberOfGenerations;
  }
  return cols;
}

/** Partition a save payload's prompt fields into `prompts` column values (`labels` is dropped). */
function mapPromptPayload(prompt: Record<string, unknown>): Partial<PromptInsert> {
  const cols: Partial<PromptInsert> = {};
  if (typeof prompt.prompt === 'string') {
    cols.prompt = prompt.prompt;
  }
  if (typeof prompt.type === 'string') {
    cols.type = prompt.type;
  }
  return cols;
}

/** Map an update payload to the mutable `prompt_groups` columns (author/_id are never updatable). */
function mapGroupUpdate(data: Record<string, unknown>): Partial<PromptGroupInsert> {
  const cols: Partial<PromptGroupInsert> = {};
  if (typeof data.name === 'string') {
    cols.name = data.name;
  }
  if (typeof data.oneliner === 'string') {
    cols.oneliner = data.oneliner;
  }
  if (typeof data.category === 'string') {
    cols.category = data.category;
  }
  if ('command' in data) {
    cols.command = data.command == null ? null : String(data.command);
  }
  if (typeof data.numberOfGenerations === 'number') {
    cols.numberOfGenerations = data.numberOfGenerations;
  }
  if (typeof data.productionId === 'string') {
    cols.productionId = data.productionId;
  }
  if (typeof data.authorName === 'string') {
    cols.authorName = data.authorName;
  }
  return cols;
}

/** Case-insensitive substring match on `prompt_groups.name` (Mongo `RegExp(escapeRegExp, 'i')`). */
function nameContains(name: string): SQL {
  const escaped = name.replace(/([%_\\])/g, '\\$1');
  return sql`${promptGroups.name} ILIKE ${`%${escaped}%`}`;
}

/** Builds `prompt_groups` WHERE conditions from a Mongo-style filter (name regex → ILIKE/`~*`). */
function promptGroupConds(filter: Record<string, unknown>): SQL[] {
  const conds: SQL[] = [];
  if (filter.name instanceof RegExp) {
    conds.push(sql`${promptGroups.name} ~* ${filter.name.source}`);
  } else if (typeof filter.name === 'string') {
    conds.push(nameContains(filter.name));
  }
  if (typeof filter.category === 'string') {
    conds.push(eq(promptGroups.category, filter.category));
  }
  if (typeof filter.author === 'string' && isUuidString(filter.author)) {
    conds.push(eq(promptGroups.author, filter.author));
  }
  if (typeof filter.command === 'string') {
    conds.push(eq(promptGroups.command, filter.command));
  }
  if (typeof filter._id === 'string') {
    conds.push(eq(promptGroups.id, filter._id));
  }
  return conds;
}

/** Builds `prompts` WHERE conditions from a Mongo-style filter (ids treated as uuid strings). */
function promptConds(filter: Record<string, unknown>): SQL[] {
  const conds: SQL[] = [];
  if (filter._id != null) {
    conds.push(eq(prompts.id, String(filter._id)));
  }
  if (filter.groupId != null) {
    conds.push(eq(prompts.groupId, String(filter.groupId)));
  }
  if (filter.author != null) {
    conds.push(eq(prompts.author, String(filter.author)));
  }
  if (typeof filter.type === 'string') {
    conds.push(eq(prompts.type, filter.type));
  }
  return conds;
}

/** Applies the system-category rewrites Mongo applied to `query.category` before matching. */
function normalizeCategory(query: Record<string, unknown>): void {
  if (!query.category) {
    delete query.category;
  } else if (query.category === SystemCategories.MY_PROMPTS) {
    delete query.category;
  } else if (query.category === SystemCategories.NO_CATEGORY) {
    query.category = '';
  } else if (query.category === SystemCategories.SHARED_PROMPTS) {
    delete query.category;
  }
}

export interface PromptDeps {
  /** Removes all ACL permissions for a resource. Injected from PermissionService. */
  removeAllPermissions: (params: { resourceType: string; resourceId: unknown }) => Promise<void>;
  /** Returns resource IDs solely owned by the given user. From createAclEntryMethods. */
  getSoleOwnedResourceIds: (
    userId: string,
    resourceTypes: string | string[],
  ) => Promise<Types.ObjectId[]>;
}

export interface PromptMethods {
  getPromptGroups(filter: Record<string, unknown>): Promise<
    | {
        promptGroups: Record<string, unknown>[];
        pageNumber: string;
        pageSize: string;
        pages: string;
      }
    | { message: string }
  >;
  deletePromptGroup(params: { _id: string }): Promise<{ message: string }>;
  getAllPromptGroups(
    filter: Record<string, unknown>,
  ): Promise<Record<string, unknown>[] | { message: string }>;
  getListPromptGroupsByAccess(params: {
    accessibleIds?: Array<string | Types.ObjectId>;
    otherParams?: Record<string, unknown>;
    limit?: number | null;
    after?: string | null;
  }): Promise<{
    object: 'list';
    data: Record<string, unknown>[];
    first_id: string | null;
    last_id: string | null;
    has_more: boolean;
    after: string | null;
  }>;
  incrementPromptGroupUsage(groupId: string): Promise<{ numberOfGenerations: number }>;
  createPromptGroup(saveData: {
    prompt: Record<string, unknown>;
    group: Record<string, unknown>;
    author: string;
    authorName: string;
  }): Promise<{ prompt: Record<string, unknown> | null; group: Record<string, unknown> }>;
  savePrompt(saveData: {
    prompt: Record<string, unknown>;
    author: string | Types.ObjectId;
  }): Promise<{ prompt: IPrompt } | { message: string }>;
  getPrompts(
    filter: Record<string, unknown>,
  ): Promise<Record<string, unknown>[] | { message: string }>;
  getPrompt(
    filter: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null | { message: string }>;
  getRandomPromptGroups(filter: {
    skip: number | string;
    limit: number | string;
  }): Promise<{ prompts: unknown[] } | { message: string }>;
  getPromptGroupsWithPrompts(
    filter: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null | { message: string }>;
  getPromptGroup(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  getOwnedPromptGroupIds(author: string): Promise<string[]>;
  deletePrompt(params: {
    promptId: string | Types.ObjectId;
    groupId: string | Types.ObjectId;
  }): Promise<{ prompt: string; promptGroup?: { message: string; id: string | Types.ObjectId } }>;
  deleteUserPrompts(userId: string): Promise<void>;
  updatePromptGroup(
    filter: Record<string, unknown>,
    data: Record<string, unknown>,
  ): Promise<IPromptGroupDocument | { message: string }>;
  makePromptProduction(promptId: string): Promise<{ message: string }>;
  updatePromptLabels(_id: string, labels: unknown): Promise<{ message: string }>;
}

export function createPromptMethods(
  _mongoose: typeof import('mongoose'),
  deps: PromptDeps,
): PromptMethods {
  const { getSoleOwnedResourceIds } = deps;

  /**
   * Batch-fetches production prompts for an array of prompt-group docs and attaches them as the
   * `productionPrompt` field (`{ _id, prompt }`), single-pass Map lookup.
   */
  async function attachProductionPrompts(
    groups: Array<Record<string, unknown>>,
  ): Promise<Array<Record<string, unknown>>> {
    const uniqueIds = [
      ...new Set(
        groups
          .map((g) => (typeof g.productionId === 'string' ? g.productionId : null))
          .filter((id): id is string => id != null),
      ),
    ];
    if (uniqueIds.length === 0) {
      return groups.map((g) => ({ ...g, productionPrompt: null }));
    }

    const rows = await getDb()
      .select({ id: prompts.id, prompt: prompts.prompt })
      .from(prompts)
      .where(inArray(prompts.id, uniqueIds));
    const promptMap = new Map(rows.map((p) => [p.id, { _id: p.id, prompt: p.prompt }]));

    return groups.map((g) => ({
      ...g,
      productionPrompt:
        typeof g.productionId === 'string' ? (promptMap.get(g.productionId) ?? null) : null,
    }));
  }

  async function getAllPromptGroups(
    filter: Record<string, unknown>,
  ): Promise<Record<string, unknown>[] | { message: string }> {
    try {
      const { name, ...query } = filter as { name?: string; [key: string]: unknown };
      normalizeCategory(query);
      const conds = promptGroupConds({ ...query, ...(name != null ? { name } : {}) });

      const rows = await getDb()
        .select()
        .from(promptGroups)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(
          desc(promptGroups.numberOfGenerations),
          desc(promptGroups.updatedAt),
          asc(promptGroups.id),
        );
      return await attachProductionPrompts(rows.map(toPromptGroupDoc));
    } catch (error) {
      logger.error('Error getting all prompt groups', error);
      return { message: 'Error getting all prompt groups' };
    }
  }

  async function getPromptGroups(filter: Record<string, unknown>): Promise<
    | {
        promptGroups: Record<string, unknown>[];
        pageNumber: string;
        pageSize: string;
        pages: string;
      }
    | { message: string }
  > {
    try {
      const {
        pageNumber = 1,
        pageSize = 10,
        name,
        ...query
      } = filter as {
        pageNumber?: number | string;
        pageSize?: number | string;
        name?: string;
        [key: string]: unknown;
      };

      const validatedPageNumber = Math.max(parseInt(String(pageNumber), 10), 1);
      const validatedPageSize = Math.max(parseInt(String(pageSize), 10), 1);
      normalizeCategory(query);
      const conds = promptGroupConds({ ...query, ...(name != null ? { name } : {}) });
      const where = conds.length ? and(...conds) : undefined;

      const skip = (validatedPageNumber - 1) * validatedPageSize;

      const [rows, countRows] = await Promise.all([
        getDb()
          .select()
          .from(promptGroups)
          .where(where)
          .orderBy(
            desc(promptGroups.numberOfGenerations),
            desc(promptGroups.updatedAt),
            asc(promptGroups.id),
          )
          .offset(skip)
          .limit(validatedPageSize),
        getDb()
          .select({ count: sql<number>`count(*)::int` })
          .from(promptGroups)
          .where(where),
      ]);

      const totalPromptGroups = countRows[0]?.count ?? 0;
      const promptGroupDocs = await attachProductionPrompts(rows.map(toPromptGroupDoc));

      return {
        promptGroups: promptGroupDocs,
        pageNumber: validatedPageNumber.toString(),
        pageSize: validatedPageSize.toString(),
        pages: Math.ceil(totalPromptGroups / validatedPageSize).toString(),
      };
    } catch (error) {
      logger.error('Error getting prompt groups', error);
      return { message: 'Error getting prompt groups' };
    }
  }

  /**
   * Delete a prompt group and its prompts (FK CASCADE), cleaning up ACL permissions.
   *
   * **Authorization is enforced upstream.** This method performs no ownership check — it deletes
   * any group by ID. Callers must gate access via `canAccessPromptGroupResource` middleware.
   */
  async function deletePromptGroup({ _id }: { _id: string }): Promise<{ message: string }> {
    const groupId = String(_id);
    const deleted = await getDb()
      .delete(promptGroups)
      .where(eq(promptGroups.id, groupId))
      .returning({ id: promptGroups.id });

    if (deleted.length === 0) {
      throw new Error('Prompt group not found');
    }

    try {
      await deps.removeAllPermissions({
        resourceType: ResourceType.PROMPTGROUP,
        resourceId: groupId,
      });
    } catch (error) {
      logger.error('Error removing promptGroup permissions:', error);
    }

    return { message: 'Prompt group deleted successfully' };
  }

  async function getListPromptGroupsByAccess({
    accessibleIds = [],
    otherParams = {},
    limit = null,
    after = null,
  }: {
    accessibleIds?: Array<string | Types.ObjectId>;
    otherParams?: Record<string, unknown>;
    limit?: number | null;
    after?: string | null;
  }): Promise<{
    object: 'list';
    data: Record<string, unknown>[];
    first_id: string | null;
    last_id: string | null;
    has_more: boolean;
    after: string | null;
  }> {
    const isPaginated = limit !== null && limit !== undefined;
    const normalizedLimit = isPaginated
      ? Math.min(Math.max(1, parseInt(String(limit)) || 20), 100)
      : null;

    const ids = accessibleIds.map((id) => String(id));
    const conds: SQL[] = [inArray(promptGroups.id, ids)];
    conds.push(...promptGroupConds(otherParams));

    if (after && typeof after === 'string' && after !== 'undefined' && after !== 'null') {
      try {
        const cursor = JSON.parse(Buffer.from(after, 'base64').toString('utf8'));
        const { numberOfGenerations = 0, updatedAt, id } = cursor;

        if (
          typeof numberOfGenerations !== 'number' ||
          !Number.isFinite(numberOfGenerations) ||
          typeof updatedAt !== 'string' ||
          Number.isNaN(new Date(updatedAt).getTime()) ||
          typeof id !== 'string' ||
          !isUuidString(id)
        ) {
          logger.warn(
            '[getListPromptGroupsByAccess] Invalid cursor fields, skipping cursor condition',
          );
        } else {
          const at = new Date(updatedAt);
          conds.push(
            or(
              sql`${promptGroups.numberOfGenerations} < ${numberOfGenerations}`,
              and(
                eq(promptGroups.numberOfGenerations, numberOfGenerations),
                sql`${promptGroups.updatedAt} < ${at}`,
              ),
              and(
                eq(promptGroups.numberOfGenerations, numberOfGenerations),
                eq(promptGroups.updatedAt, at),
                sql`${promptGroups.id} > ${id}`,
              ),
            ) as SQL,
          );
        }
      } catch (error) {
        logger.warn('Invalid cursor:', (error as Error).message);
      }
    }

    const query = getDb()
      .select()
      .from(promptGroups)
      .where(and(...conds))
      .orderBy(
        desc(promptGroups.numberOfGenerations),
        desc(promptGroups.updatedAt),
        asc(promptGroups.id),
      )
      .$dynamic();

    if (isPaginated && normalizedLimit) {
      query.limit(normalizedLimit + 1);
    }

    const rows = await query;
    const promptGroupDocs = await attachProductionPrompts(rows.map(toPromptGroupDoc));

    const hasMore =
      isPaginated && normalizedLimit ? promptGroupDocs.length > normalizedLimit : false;
    const data =
      isPaginated && normalizedLimit ? promptGroupDocs.slice(0, normalizedLimit) : promptGroupDocs;

    let nextCursor: string | null = null;
    if (isPaginated && hasMore && data.length > 0 && normalizedLimit) {
      const lastGroup = promptGroupDocs[normalizedLimit - 1];
      nextCursor = Buffer.from(
        JSON.stringify({
          numberOfGenerations: lastGroup.numberOfGenerations,
          updatedAt: (lastGroup.updatedAt as Date).toISOString(),
          id: lastGroup._id as string,
        }),
      ).toString('base64');
    }

    return {
      object: 'list' as const,
      data,
      first_id: data.length > 0 ? (data[0]._id as string) : null,
      last_id: data.length > 0 ? (data[data.length - 1]._id as string) : null,
      has_more: hasMore,
      after: nextCursor,
    };
  }

  async function incrementPromptGroupUsage(
    groupId: string,
  ): Promise<{ numberOfGenerations: number }> {
    if (!isUuidString(groupId)) {
      throw new Error('Invalid groupId');
    }

    const rows = await getDb()
      .update(promptGroups)
      .set({ numberOfGenerations: sql`${promptGroups.numberOfGenerations} + 1` })
      .where(eq(promptGroups.id, groupId))
      .returning({ numberOfGenerations: promptGroups.numberOfGenerations });

    if (rows.length === 0) {
      throw new Error('Prompt group not found');
    }

    return { numberOfGenerations: rows[0].numberOfGenerations };
  }

  /**
   * Create a prompt group and its initial prompt atomically (one transaction resolves the circular
   * `production_id` FK: insert group with NULL, insert prompt, then set `production_id`).
   */
  async function createPromptGroup(saveData: {
    prompt: Record<string, unknown>;
    group: Record<string, unknown>;
    author: string;
    authorName: string;
  }): Promise<{ prompt: Record<string, unknown> | null; group: Record<string, unknown> }> {
    try {
      const { prompt, group, author, authorName } = saveData;
      return await withTransaction(async (tx) => {
        const [groupRow] = await tx
          .insert(promptGroups)
          .values({
            ...mapGroupPayload(group),
            id: newId(),
            author,
            authorName,
            productionId: null,
            tenantId: getInsertTenantId(),
          } as PromptGroupInsert)
          .returning();

        const [promptRow] = await tx
          .insert(prompts)
          .values({
            ...mapPromptPayload(prompt),
            id: newId(),
            groupId: groupRow.id,
            author,
            tenantId: getInsertTenantId(),
          } as PromptInsert)
          .returning();

        const [updatedGroup] = await tx
          .update(promptGroups)
          .set({ productionId: promptRow.id })
          .where(eq(promptGroups.id, groupRow.id))
          .returning();

        return {
          prompt: toPromptDoc(promptRow),
          group: {
            ...toPromptGroupDoc(updatedGroup),
            productionPrompt: { prompt: promptRow.prompt },
          },
        };
      });
    } catch (error) {
      logger.error('Error saving prompt group', error);
      throw new Error('Error saving prompt group');
    }
  }

  async function savePrompt(saveData: {
    prompt: Record<string, unknown>;
    author: string | Types.ObjectId;
  }): Promise<{ prompt: IPrompt } | { message: string }> {
    try {
      const { prompt, author } = saveData;
      const [row] = await getDb()
        .insert(prompts)
        .values({
          ...mapPromptPayload(prompt),
          id: newId(),
          groupId: String(prompt.groupId),
          author: String(author),
          tenantId: getInsertTenantId(),
        } as PromptInsert)
        .returning();
      return { prompt: toLean<IPrompt>(toPromptDoc(row)) };
    } catch (error) {
      logger.error('Error saving prompt', error);
      return { message: 'Error saving prompt' };
    }
  }

  async function getPrompts(
    filter: Record<string, unknown>,
  ): Promise<Record<string, unknown>[] | { message: string }> {
    try {
      const conds = promptConds(filter);
      const rows = await getDb()
        .select()
        .from(prompts)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(prompts.createdAt));
      return rows.map(toPromptDoc);
    } catch (error) {
      logger.error('Error getting prompts', error);
      return { message: 'Error getting prompts' };
    }
  }

  async function getPrompt(
    filter: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null | { message: string }> {
    try {
      const conds = promptConds(filter);
      const rows = await getDb()
        .select()
        .from(prompts)
        .where(conds.length ? and(...conds) : undefined)
        .limit(1);
      return rows.length ? toPromptDoc(rows[0]) : null;
    } catch (error) {
      logger.error('Error getting prompt', error);
      return { message: 'Error getting prompt' };
    }
  }

  async function getRandomPromptGroups(filter: {
    skip: number | string;
    limit: number | string;
  }): Promise<{ prompts: unknown[] } | { message: string }> {
    try {
      const categoryRows = await getDb()
        .selectDistinct({ category: promptGroups.category })
        .from(promptGroups)
        .where(ne(promptGroups.category, ''));
      const categories = categoryRows.map((r) => r.category);

      for (let i = categories.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [categories[i], categories[j]] = [categories[j], categories[i]];
      }

      const skip = +filter.skip;
      const limit = +filter.limit;
      const selectedCategories = categories.slice(skip, skip + limit);

      if (selectedCategories.length === 0) {
        return { prompts: [] };
      }

      const rows = await getDb()
        .select()
        .from(promptGroups)
        .where(inArray(promptGroups.category, selectedCategories));

      const groupByCategory = new Map<string, Record<string, unknown>>();
      for (const row of rows) {
        if (!groupByCategory.has(row.category)) {
          groupByCategory.set(row.category, toPromptGroupDoc(row));
        }
      }

      const selectedPrompts = selectedCategories
        .map((cat) => groupByCategory.get(cat))
        .filter(Boolean);

      return { prompts: selectedPrompts };
    } catch (error) {
      logger.error('Error getting prompt groups', error);
      return { message: 'Error getting prompt groups' };
    }
  }

  async function getPromptGroupsWithPrompts(
    filter: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null | { message: string }> {
    try {
      const conds = promptGroupConds(filter);
      const rows = await getDb()
        .select()
        .from(promptGroups)
        .where(conds.length ? and(...conds) : undefined)
        .limit(1);
      if (rows.length === 0) {
        return null;
      }

      const promptRows = await getDb()
        .select()
        .from(prompts)
        .where(eq(prompts.groupId, rows[0].id));

      const groupDoc = toPromptGroupDoc(rows[0]);
      delete groupDoc._id;
      groupDoc.prompts = promptRows.map((row) => {
        const doc = toPromptDoc(row);
        delete doc._id;
        return doc;
      });
      return groupDoc;
    } catch (error) {
      logger.error('Error getting prompt groups', error);
      return { message: 'Error getting prompt groups' };
    }
  }

  /**
   * Get a single prompt group with its production prompt via LEFT JOIN. RLS scopes the join, so a
   * production prompt owned by a different tenant is invisible (yields `productionPrompt: null`),
   * matching the former app-side tenant guard; `SYSTEM_TENANT_ID` context sees all.
   */
  async function getPromptGroup(
    filter: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    try {
      if (filter._id != null && !isUuidString(String(filter._id))) {
        return null;
      }
      const conds = promptGroupConds(filter);
      const rows = await getDb()
        .select({ group: promptGroups, prod: prompts })
        .from(promptGroups)
        .leftJoin(prompts, eq(prompts.id, promptGroups.productionId))
        .where(conds.length ? and(...conds) : undefined)
        .limit(1);

      if (rows.length === 0) {
        return null;
      }
      const { group, prod } = rows[0];
      const doc = toPromptGroupDoc(group);
      doc.productionPrompt = prod && prod.id ? toPromptDoc(prod) : null;
      return doc;
    } catch (error) {
      logger.error('Error getting prompt group', error);
      return null;
    }
  }

  /**
   * Returns the `_id` values (uuid strings) of all prompt groups authored by the given user. Used by
   * the "Shared Prompts" and "My Prompts" filters to distinguish owned from shared prompts.
   */
  async function getOwnedPromptGroupIds(author: string): Promise<string[]> {
    try {
      if (!author || !isUuidString(author)) {
        logger.warn('getOwnedPromptGroupIds called with invalid author', { author });
        return [];
      }
      const rows = await getDb()
        .select({ id: promptGroups.id })
        .from(promptGroups)
        .where(eq(promptGroups.author, author));
      return rows.map((g) => g.id);
    } catch (error) {
      logger.error('Error getting owned prompt group IDs', error);
      return [];
    }
  }

  /**
   * Delete a prompt, removing the group (and its prompts, via FK CASCADE) if it was the last one.
   *
   * **Authorization is enforced upstream.** This method performs no ownership check.
   */
  async function deletePrompt({
    promptId,
    groupId,
  }: {
    promptId: string | Types.ObjectId;
    groupId: string | Types.ObjectId;
  }): Promise<{ prompt: string; promptGroup?: { message: string; id: string | Types.ObjectId } }> {
    const pid = String(promptId);
    const gid = String(groupId);

    const deleted = await getDb()
      .delete(prompts)
      .where(and(eq(prompts.id, pid), eq(prompts.groupId, gid)))
      .returning({ id: prompts.id });
    if (deleted.length === 0) {
      throw new Error('Failed to delete the prompt');
    }

    const remainingPrompts = await getDb()
      .select({ id: prompts.id })
      .from(prompts)
      .where(eq(prompts.groupId, gid))
      .orderBy(asc(prompts.createdAt));

    if (remainingPrompts.length === 0) {
      try {
        await deps.removeAllPermissions({
          resourceType: ResourceType.PROMPTGROUP,
          resourceId: gid,
        });
      } catch (error) {
        logger.error('Error removing promptGroup permissions:', error);
      }

      await getDb().delete(promptGroups).where(eq(promptGroups.id, gid));

      return {
        prompt: 'Prompt deleted successfully',
        promptGroup: { message: 'Prompt group deleted successfully', id: gid },
      };
    }

    const [group] = await getDb()
      .select({ productionId: promptGroups.productionId })
      .from(promptGroups)
      .where(eq(promptGroups.id, gid))
      .limit(1);
    if (group && group.productionId === pid) {
      await getDb()
        .update(promptGroups)
        .set({ productionId: remainingPrompts[remainingPrompts.length - 1].id })
        .where(eq(promptGroups.id, gid));
    }

    return { prompt: 'Prompt deleted successfully' };
  }

  /**
   * Deletes prompt groups solely owned by the user and their prompts (FK CASCADE) plus ACL entries.
   * Groups with other owners are left intact. Legacy (pre-ACL) groups — authored by the user but
   * with no ACL entries — are also removed so the permission migration cannot orphan them.
   */
  async function deleteUserPrompts(userId: string): Promise<void> {
    try {
      const uid = String(userId);
      const soleOwnedIds = (await getSoleOwnedResourceIds(uid, ResourceType.PROMPTGROUP)).map(
        (id) => String(id),
      );

      const authoredGroups = await getDb()
        .select({ id: promptGroups.id })
        .from(promptGroups)
        .where(eq(promptGroups.author, uid));
      const authoredGroupIds = authoredGroups.map((g) => g.id);

      const migratedEntries =
        authoredGroupIds.length > 0
          ? await getDb()
              .select({ resourceId: aclEntries.resourceId })
              .from(aclEntries)
              .where(
                and(
                  eq(aclEntries.resourceType, ResourceType.PROMPTGROUP),
                  inArray(aclEntries.resourceId, authoredGroupIds),
                ),
              )
          : [];
      const migratedIds = new Set(migratedEntries.map((e) => e.resourceId));
      const legacyGroupIds = authoredGroupIds.filter((id) => !migratedIds.has(id));

      const allGroupIdsToDelete = [...new Set([...soleOwnedIds, ...legacyGroupIds])];

      if (allGroupIdsToDelete.length === 0) {
        return;
      }

      await Promise.all(
        allGroupIdsToDelete.map((id) =>
          deps
            .removeAllPermissions({ resourceType: ResourceType.PROMPTGROUP, resourceId: id })
            .catch((error) =>
              logger.error('[deleteUserPrompts] Error removing promptGroup permissions:', error),
            ),
        ),
      );

      await getDb().delete(promptGroups).where(inArray(promptGroups.id, allGroupIdsToDelete));
    } catch (error) {
      logger.error('[deleteUserPrompts] General error:', error);
    }
  }

  async function updatePromptGroup(
    filter: Record<string, unknown>,
    data: Record<string, unknown>,
  ): Promise<IPromptGroupDocument | { message: string }> {
    try {
      const conds = promptGroupConds(filter);
      if (conds.length === 0) {
        throw new Error('Prompt group not found');
      }
      const rows = await getDb()
        .update(promptGroups)
        .set(mapGroupUpdate(data))
        .where(and(...conds))
        .returning();

      if (rows.length === 0) {
        throw new Error('Prompt group not found');
      }

      return toLean<IPromptGroupDocument>(toPromptGroupDoc(rows[0]));
    } catch (error) {
      logger.error('Error updating prompt group', error);
      return { message: 'Error updating prompt group' };
    }
  }

  async function makePromptProduction(promptId: string): Promise<{ message: string }> {
    try {
      const pid = String(promptId);
      const [prompt] = await getDb()
        .select({ id: prompts.id, groupId: prompts.groupId })
        .from(prompts)
        .where(eq(prompts.id, pid))
        .limit(1);

      if (!prompt) {
        throw new Error('Prompt not found');
      }

      await getDb()
        .update(promptGroups)
        .set({ productionId: prompt.id })
        .where(eq(promptGroups.id, prompt.groupId));

      return { message: 'Prompt production made successfully' };
    } catch (error) {
      logger.error('Error making prompt production', error);
      return { message: 'Error making prompt production' };
    }
  }

  /**
   * Verifies the prompt exists and reports success. The former `labels` write is removed — the field
   * is absent from the schema and was silently discarded by Mongo strict mode (p2-schema §4).
   */
  async function updatePromptLabels(_id: string, _labels: unknown): Promise<{ message: string }> {
    try {
      if (!isUuidString(String(_id))) {
        return { message: 'Prompt not found' };
      }
      const rows = await getDb()
        .select({ id: prompts.id })
        .from(prompts)
        .where(eq(prompts.id, String(_id)))
        .limit(1);
      if (rows.length === 0) {
        return { message: 'Prompt not found' };
      }
      return { message: 'Prompt labels updated successfully' };
    } catch (error) {
      logger.error('Error updating prompt labels', error);
      return { message: 'Error updating prompt labels' };
    }
  }

  return {
    getPromptGroups,
    deletePromptGroup,
    getAllPromptGroups,
    getListPromptGroupsByAccess,
    incrementPromptGroupUsage,
    createPromptGroup,
    savePrompt,
    getPrompts,
    getPrompt,
    getRandomPromptGroups,
    getPromptGroupsWithPrompts,
    getPromptGroup,
    getOwnedPromptGroupIds,
    deletePrompt,
    deleteUserPrompts,
    updatePromptGroup,
    makePromptProduction,
    updatePromptLabels,
  };
}
