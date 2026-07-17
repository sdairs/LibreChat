import { nanoid } from 'nanoid';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { RootFilterQuery, Types } from 'mongoose';
import type { MCPOptions } from 'librechat-data-provider';
import type { MCPServerDocument } from '../types';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { mcpServers } from '~/db/schema';
import logger from '~/config/winston';

const NORMALIZED_LIMIT_DEFAULT = 20;
const MAX_CREATE_RETRIES = 10;
const RETRY_BASE_DELAY_MS = 25;
const RETRY_MAX_DELAY_MS = 200;

type MCPServerRow = typeof mcpServers.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a mapped PG row (plain object with string ids) is
 * presented as the frozen `MCPServerDocument` contract (a mongoose `Document` subtype at the type level).
 */
function toLean(doc: object): MCPServerDocument {
  return doc as MCPServerDocument;
}

/**
 * Maps a `mcp_servers` row to a lean, Mongo-parity document: `id`→`_id` (uuid string), parsed
 * `config`, `null` `author` dropped by `stripNulls`.
 */
function toMCPServerDoc(row: MCPServerRow): MCPServerDocument {
  return toLean(
    stripNulls({
      _id: row.id,
      serverName: row.serverName,
      config: row.config as MCPOptions,
      author: row.author,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/**
 * Escapes special regex characters in a string so they are treated literally.
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Generates a URL-friendly server name from a title.
 * Converts to lowercase, replaces spaces with hyphens, removes special characters.
 */
function generateServerNameFromTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '') // Remove special chars except spaces and hyphens
    .replace(/\s+/g, '-') // Replace spaces with hyphens
    .replace(/-+/g, '-') // Remove consecutive hyphens
    .replace(/^-|-$/g, ''); // Trim leading/trailing hyphens

  return slug || 'mcp-server'; // Fallback if empty
}

/**
 * Finds the next available server name by checking DB and reserved-name collisions.
 * If baseName is taken or reserved, returns baseName-2, baseName-3, etc. RLS scopes the DB scan to
 * the active tenant, matching the Mongo tenant-isolation plugin.
 */
async function findNextAvailableServerName(
  baseName: string,
  reservedServerNames: Set<string> = new Set(),
): Promise<string> {
  const escapedBaseName = escapeRegex(baseName);
  const pattern = `^${escapedBaseName}(-[0-9]+)?$`;
  const existing = await getDb()
    .select({ serverName: mcpServers.serverName })
    .from(mcpServers)
    .where(sql`${mcpServers.serverName} ~ ${pattern}`);

  const patternRegex = new RegExp(`^${escapedBaseName}(-\\d+)?$`);
  const existingNames = new Set([
    ...existing.map((server) => server.serverName),
    ...Array.from(reservedServerNames).filter((serverName) => patternRegex.test(serverName)),
  ]);

  if (existingNames.size === 0) {
    return baseName;
  }

  const numbers = Array.from(existingNames).map((serverName) => {
    const match = serverName.match(/-(\d+)$/);
    return match ? parseInt(match[1], 10) : 1;
  });

  const maxNumber = Math.max(...numbers);
  return `${baseName}-${maxNumber + 1}`;
}

/** Translates the small set of Mongo `otherParams` filters used by callers into SQL. */
function buildOtherParamsWhere(otherParams: Record<string, unknown>): SQL | undefined {
  const conds: SQL[] = [];
  for (const [key, value] of Object.entries(otherParams)) {
    if (key === 'serverName') {
      conds.push(eq(mcpServers.serverName, value as string));
      continue;
    }
    if (key.startsWith('config.')) {
      const path = key.slice('config.'.length).split('.');
      conds.push(sql`${mcpServers.config}#>>${`{${path.join(',')}}`} = ${String(value)}`);
      continue;
    }
  }
  if (conds.length === 0) {
    return undefined;
  }
  return conds.length === 1 ? conds[0] : and(...conds);
}

interface MCPCursor {
  updatedAt: string;
  _id: string;
}

/** `(updated_at < c.updatedAt) OR (updated_at = c.updatedAt AND id > c._id)` — the keyset predicate. */
function cursorCondition(cursor: MCPCursor): SQL {
  const cursorDate = new Date(cursor.updatedAt);
  return sql`(${mcpServers.updatedAt} < ${cursorDate} OR (${mcpServers.updatedAt} = ${cursorDate} AND ${mcpServers.id} > ${cursor._id}))`;
}

export function createMCPServerMethods(_mongoose: typeof import('mongoose')): {
  createMCPServer: (data: {
    config: MCPOptions;
    author: string | Types.ObjectId;
    reservedServerNames?: Iterable<string>;
  }) => Promise<MCPServerDocument>;
  findMCPServerByServerName: (serverName: string) => Promise<MCPServerDocument | null>;
  findMCPServerByObjectId: (_id: string | Types.ObjectId) => Promise<MCPServerDocument | null>;
  findMCPServersByAuthor: (authorId: string | Types.ObjectId) => Promise<MCPServerDocument[]>;
  getListMCPServersByIds: ({
    ids,
    otherParams,
    limit,
    after,
  }: {
    ids?: Types.ObjectId[];
    otherParams?: RootFilterQuery<MCPServerDocument>;
    limit?: number | null;
    after?: string | null;
  }) => Promise<{
    data: MCPServerDocument[];
    has_more: boolean;
    after: string | null;
  }>;
  getListMCPServersByNames: ({ names }: { names: string[] }) => Promise<{
    data: MCPServerDocument[];
  }>;
  updateMCPServer: (
    serverName: string,
    updateData: { config?: MCPOptions },
  ) => Promise<MCPServerDocument | null>;
  deleteMCPServer: (serverName: string) => Promise<MCPServerDocument | null>;
  deleteMCPServersByIds: (ids: Array<string | Types.ObjectId>) => Promise<number>;
} {
  /**
   * Create a new MCP server, resolving serverName collisions via a retry loop. The Mongo dup-key
   * (E11000) catch is replaced by `ON CONFLICT (server_name, tenant_id) DO NOTHING`: an empty
   * RETURNING means the name was taken concurrently (TOCTOU), so a fresh available name is computed
   * and the insert is retried with capped backoff.
   */
  async function createMCPServer(data: {
    config: MCPOptions;
    author: string | Types.ObjectId;
    reservedServerNames?: Iterable<string>;
  }): Promise<MCPServerDocument> {
    const reservedServerNames = new Set(data.reservedServerNames ?? []);
    const author = data.author == null ? null : String(data.author);

    for (let attempt = 0; attempt < MAX_CREATE_RETRIES; attempt++) {
      let serverName: string;
      if (data.config.title) {
        const baseSlug = generateServerNameFromTitle(data.config.title);
        serverName = await findNextAvailableServerName(baseSlug, reservedServerNames);
      } else {
        serverName = `mcp-${nanoid(16)}`;
      }

      const rows = await getDb()
        .insert(mcpServers)
        .values({
          id: newId(),
          serverName,
          config: data.config,
          author,
          tenantId: getInsertTenantId(),
        })
        .onConflictDoNothing({ target: [mcpServers.serverName, mcpServers.tenantId] })
        .returning();

      if (rows.length > 0) {
        return toMCPServerDoc(rows[0]);
      }

      const delay = Math.min(RETRY_BASE_DELAY_MS * Math.pow(2, attempt), RETRY_MAX_DELAY_MS);
      logger.debug(
        `[createMCPServer] serverName '${serverName}' taken, retrying (attempt ${attempt + 2}/${MAX_CREATE_RETRIES}) after ${delay}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    throw new Error('[createMCPServer] Failed to create MCP server after retries');
  }

  /**
   * Find an MCP server by serverName
   */
  async function findMCPServerByServerName(serverName: string): Promise<MCPServerDocument | null> {
    const rows = await getDb()
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.serverName, serverName))
      .limit(1);
    return rows.length > 0 ? toMCPServerDoc(rows[0]) : null;
  }

  /**
   * Find an MCP server by its primary-key uuid (formerly the Mongo ObjectId).
   */
  async function findMCPServerByObjectId(
    _id: string | Types.ObjectId,
  ): Promise<MCPServerDocument | null> {
    const rows = await getDb()
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.id, String(_id)))
      .limit(1);
    return rows.length > 0 ? toMCPServerDoc(rows[0]) : null;
  }

  /**
   * Find MCP servers by author, sorted by most-recently updated.
   */
  async function findMCPServersByAuthor(
    authorId: string | Types.ObjectId,
  ): Promise<MCPServerDocument[]> {
    const rows = await getDb()
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.author, String(authorId)))
      .orderBy(desc(mcpServers.updatedAt));
    return rows.map(toMCPServerDoc);
  }

  /**
   * Get a paginated list of MCP servers by IDs with optional filtering and keyset pagination.
   */
  async function getListMCPServersByIds({
    ids = [],
    otherParams = {},
    limit = null,
    after = null,
  }: {
    ids?: Types.ObjectId[];
    otherParams?: RootFilterQuery<MCPServerDocument>;
    limit?: number | null;
    after?: string | null;
  }): Promise<{
    data: MCPServerDocument[];
    has_more: boolean;
    after: string | null;
  }> {
    const idStrings = ids.map(String);
    if (idStrings.length === 0) {
      return { data: [], has_more: false, after: null };
    }

    const isPaginated = limit !== null && limit !== undefined;
    const normalizedLimit = isPaginated
      ? Math.min(Math.max(1, parseInt(String(limit)) || NORMALIZED_LIMIT_DEFAULT), 100)
      : null;

    const conds: SQL[] = [inArray(mcpServers.id, idStrings)];
    const otherWhere = buildOtherParamsWhere(otherParams as Record<string, unknown>);
    if (otherWhere) {
      conds.push(otherWhere);
    }

    if (after) {
      try {
        const cursor = JSON.parse(Buffer.from(after, 'base64').toString('utf8')) as MCPCursor;
        conds.push(cursorCondition(cursor));
      } catch (error) {
        logger.warn('[getListMCPServersByIds] Invalid cursor provided', error);
      }
    }

    const where = conds.length === 1 ? conds[0] : and(...conds);
    const orderBy = [desc(mcpServers.updatedAt), asc(mcpServers.id)];

    if (normalizedLimit === null) {
      const rows = await getDb()
        .select()
        .from(mcpServers)
        .where(where)
        .orderBy(...orderBy);
      return { data: rows.map(toMCPServerDoc), has_more: false, after: null };
    }

    const rows = await getDb()
      .select()
      .from(mcpServers)
      .where(where)
      .orderBy(...orderBy)
      .limit(normalizedLimit + 1);

    const hasMore = rows.length > normalizedLimit;
    const data = (hasMore ? rows.slice(0, normalizedLimit) : rows).map(toMCPServerDoc);

    let nextCursor: string | null = null;
    if (hasMore && data.length > 0) {
      const lastItem = data[data.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({ updatedAt: lastItem.updatedAt, _id: lastItem._id }),
      ).toString('base64');
    }

    return { data, has_more: hasMore, after: nextCursor };
  }

  /**
   * Update an MCP server's config. Returns the updated document (Mongo `new: true`) or null.
   */
  async function updateMCPServer(
    serverName: string,
    updateData: { config?: MCPOptions },
  ): Promise<MCPServerDocument | null> {
    if (updateData.config === undefined) {
      return findMCPServerByServerName(serverName);
    }
    const rows = await getDb()
      .update(mcpServers)
      .set({ config: updateData.config })
      .where(eq(mcpServers.serverName, serverName))
      .returning();
    return rows.length > 0 ? toMCPServerDoc(rows[0]) : null;
  }

  /**
   * Delete an MCP server by serverName. Returns the deleted document or null.
   */
  async function deleteMCPServer(serverName: string): Promise<MCPServerDocument | null> {
    const rows = await getDb()
      .delete(mcpServers)
      .where(eq(mcpServers.serverName, serverName))
      .returning();
    return rows.length > 0 ? toMCPServerDoc(rows[0]) : null;
  }

  /**
   * Delete MCP servers by their primary-key uuids. Returns the number of rows removed. Ports the
   * `UserController` sole-owner cleanup `deleteMany({ _id: { $in } })`.
   */
  async function deleteMCPServersByIds(ids: Array<string | Types.ObjectId>): Promise<number> {
    const idStrings = ids.map(String);
    if (idStrings.length === 0) {
      return 0;
    }
    const rows = await getDb()
      .delete(mcpServers)
      .where(inArray(mcpServers.id, idStrings))
      .returning({ id: mcpServers.id });
    return rows.length;
  }

  /**
   * Get MCP servers by their serverName strings.
   */
  async function getListMCPServersByNames({ names = [] }: { names: string[] }): Promise<{
    data: MCPServerDocument[];
  }> {
    if (names.length === 0) {
      return { data: [] };
    }
    const rows = await getDb()
      .select()
      .from(mcpServers)
      .where(inArray(mcpServers.serverName, names));
    return { data: rows.map(toMCPServerDoc) };
  }

  return {
    createMCPServer,
    findMCPServerByServerName,
    findMCPServerByObjectId,
    findMCPServersByAuthor,
    getListMCPServersByIds,
    getListMCPServersByNames,
    updateMCPServer,
    deleteMCPServer,
    deleteMCPServersByIds,
  };
}

export type MCPServerMethods = ReturnType<typeof createMCPServerMethods>;
