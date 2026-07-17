import crypto from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  Constants,
  EToolResources,
  ResourceType,
  actionDelimiter,
  isActionTool,
} from 'librechat-data-provider';

import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { FilterQuery, Types } from 'mongoose';
import type { AgentToolResources } from 'librechat-data-provider';
import type { IAgent } from '~/types';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { agents, aclEntries, users } from '~/db/schema';
import { filterExistingSkillIds } from './skill';
import logger from '~/config/winston';

const { mcp_delimiter } = Constants;

type AgentRow = typeof agents.$inferSelect;
type AgentInsert = typeof agents.$inferInsert;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a mapped PG row (plain object with string ids) is
 * presented as the frozen client-contract type (a mongoose `Document` subtype at the type level).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** A UUID string — used to guard `uuid` columns against invalid-cast errors before querying. */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

/**
 * Mirrors `TOOL_RESOURCE_KEYS` in `@librechat/api` — the subset of
 * `EToolResources` that actually carries `file_ids` on an agent document.
 * `code_interpreter` is excluded (it belongs to the Assistants API, not
 * `AgentToolResources`).
 */
const TOOL_RESOURCE_KEYS: ReadonlyArray<keyof AgentToolResources> = [
  EToolResources.execute_code,
  EToolResources.file_search,
  EToolResources.image_edit,
  EToolResources.context,
  EToolResources.ocr,
];

/**
 * Client-contract field → column-value setter. Each setter carries its own cast so the
 * contract↔column partition stays type-safe without `any`. Identity/ref/timestamp keys
 * (`id`, `_id`, `author`, `versions`, …) are handled explicitly by callers, never here.
 */
const COLUMN_SETTERS: Record<string, (c: Partial<AgentInsert>, v: unknown) => void> = {
  name: (c, v) => {
    c.name = v as string | null;
  },
  description: (c, v) => {
    c.description = v as string | null;
  },
  instructions: (c, v) => {
    c.instructions = v as string | null;
  },
  avatar: (c, v) => {
    c.avatar = v;
  },
  provider: (c, v) => {
    c.provider = v as string;
  },
  model: (c, v) => {
    c.model = v as string;
  },
  model_parameters: (c, v) => {
    c.modelParameters = v;
  },
  artifacts: (c, v) => {
    c.artifacts = v as string | null;
  },
  access_level: (c, v) => {
    c.accessLevel = v as number | null;
  },
  recursion_limit: (c, v) => {
    c.recursionLimit = v as number | null;
  },
  tools: (c, v) => {
    c.tools = v as string[] | null;
  },
  skills: (c, v) => {
    c.skills = v as string[] | null;
  },
  skills_enabled: (c, v) => {
    c.skillsEnabled = v as boolean | null;
  },
  tool_kwargs: (c, v) => {
    c.toolKwargs = v;
  },
  actions: (c, v) => {
    c.actions = v as string[] | null;
  },
  authorName: (c, v) => {
    c.authorName = v as string | null;
  },
  hide_sequential_outputs: (c, v) => {
    c.hideSequentialOutputs = v as boolean | null;
  },
  end_after_tools: (c, v) => {
    c.endAfterTools = v as boolean | null;
  },
  stateful_code_sessions: (c, v) => {
    c.statefulCodeSessions = v as boolean | null;
  },
  agent_ids: (c, v) => {
    c.agentIds = v as string[] | null;
  },
  edges: (c, v) => {
    c.edges = v;
  },
  conversation_starters: (c, v) => {
    c.conversationStarters = v as string[];
  },
  tool_resources: (c, v) => {
    c.toolResources = v;
  },
  category: (c, v) => {
    c.category = v as string;
  },
  support_contact: (c, v) => {
    c.supportContact = v;
  },
  is_promoted: (c, v) => {
    c.isPromoted = v as boolean;
  },
  mcpServerNames: (c, v) => {
    c.mcpServerNames = v as string[];
  },
  tool_options: (c, v) => {
    c.toolOptions = v;
  },
  subagents: (c, v) => {
    c.subagents = v;
  },
  memory_scope: (c, v) => {
    c.memoryScope = v as string | null;
  },
};

/** Version snapshots and comparison ignore identity/ref/timestamp fields (Mongo parity). */
const VERSION_META = new Set(['_id', 'id', '__v', 'author', 'versions', 'tenantId']);

/** Maps the known contract keys of a payload to `agents` column values (unknown keys ignored). */
function mapContractToColumns(data: Record<string, unknown>): Partial<AgentInsert> {
  const columns: Partial<AgentInsert> = {};
  for (const [key, value] of Object.entries(data)) {
    const setter = COLUMN_SETTERS[key];
    if (setter) {
      setter(columns, value);
    }
  }
  return columns;
}

/** Maps an `agents` row to the lean, Mongo-parity document object (`_id`/`id` split, `null`s dropped). */
function agentDocFields(row: AgentRow): Record<string, unknown> {
  return stripNulls({
    _id: row.id,
    id: row.agentId,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    avatar: row.avatar,
    provider: row.provider,
    model: row.model,
    model_parameters: row.modelParameters,
    artifacts: row.artifacts,
    access_level: row.accessLevel,
    recursion_limit: row.recursionLimit,
    tools: row.tools,
    skills: row.skills,
    skills_enabled: row.skillsEnabled,
    tool_kwargs: row.toolKwargs,
    actions: row.actions,
    author: row.author,
    authorName: row.authorName,
    hide_sequential_outputs: row.hideSequentialOutputs,
    end_after_tools: row.endAfterTools,
    stateful_code_sessions: row.statefulCodeSessions,
    agent_ids: row.agentIds ?? [],
    edges: row.edges,
    conversation_starters: row.conversationStarters,
    tool_resources: row.toolResources,
    versions: row.versions,
    category: row.category,
    support_contact: row.supportContact,
    is_promoted: row.isPromoted,
    mcpServerNames: row.mcpServerNames,
    tool_options: row.toolOptions,
    subagents: row.subagents,
    memory_scope: row.memoryScope,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Maps an `agents` row to the lean, Mongo-parity `IAgent` document. */
function toAgentDoc(row: AgentRow): IAgent {
  return toLean<IAgent>(agentDocFields(row));
}

/** Derives the version-snapshot base from mapped doc fields (drops identity/ref/versions keys). */
function toVersionData(fields: Record<string, unknown>): Record<string, unknown> {
  const versionData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!VERSION_META.has(key)) {
      versionData[key] = value;
    }
  }
  return versionData;
}

/**
 * Extracts unique MCP server names from tools array.
 * Tools format: "toolName_mcp_serverName" or "sys__server__sys_mcp_serverName"
 */
function extractMCPServerNames(tools: string[] | undefined | null): string[] {
  if (!tools || !Array.isArray(tools)) {
    return [];
  }
  const serverNames = new Set<string>();
  for (const tool of tools) {
    if (!tool || !tool.includes(mcp_delimiter) || isActionTool(tool)) {
      continue;
    }
    const parts = tool.split(mcp_delimiter);
    if (parts.length >= 2) {
      serverNames.add(parts[parts.length - 1]);
    }
  }
  return Array.from(serverNames);
}

/**
 * Check if a version already exists in the versions array, excluding timestamp and author fields.
 */
function isDuplicateVersion(
  updateData: Record<string, unknown>,
  currentData: Record<string, unknown>,
  versions: Record<string, unknown>[],
  actionsHash: string | null = null,
): Record<string, unknown> | null {
  if (!versions || versions.length === 0) {
    return null;
  }

  const excludeFields = [
    '_id',
    'id',
    'createdAt',
    'updatedAt',
    'author',
    'updatedBy',
    'created_at',
    'updated_at',
    '__v',
    'versions',
    'actionsHash',
  ];

  const { $push: _$push, $pull: _$pull, $addToSet: _$addToSet, ...directUpdates } = updateData;

  if (Object.keys(directUpdates).length === 0 && !actionsHash) {
    return null;
  }

  const wouldBeVersion = { ...currentData, ...directUpdates } as Record<string, unknown>;
  const lastVersion = versions[versions.length - 1] as Record<string, unknown>;

  if (actionsHash && lastVersion.actionsHash !== actionsHash) {
    return null;
  }

  const allFields = new Set([...Object.keys(wouldBeVersion), ...Object.keys(lastVersion)]);
  const importantFields = Array.from(allFields).filter((field) => !excludeFields.includes(field));

  let isMatch = true;
  for (const field of importantFields) {
    const wouldBeValue = wouldBeVersion[field];
    const lastVersionValue = lastVersion[field];

    if (!wouldBeValue && !lastVersionValue) {
      continue;
    }

    // Handle arrays
    if (Array.isArray(wouldBeValue) || Array.isArray(lastVersionValue)) {
      let wouldBeArr: unknown[];
      if (Array.isArray(wouldBeValue)) {
        wouldBeArr = wouldBeValue;
      } else if (wouldBeValue == null) {
        wouldBeArr = [];
      } else {
        wouldBeArr = [wouldBeValue];
      }

      let lastVersionArr: unknown[];
      if (Array.isArray(lastVersionValue)) {
        lastVersionArr = lastVersionValue;
      } else if (lastVersionValue == null) {
        lastVersionArr = [];
      } else {
        lastVersionArr = [lastVersionValue];
      }

      if (wouldBeArr.length !== lastVersionArr.length) {
        isMatch = false;
        break;
      }

      if (wouldBeArr.length > 0 && typeof wouldBeArr[0] === 'object' && wouldBeArr[0] !== null) {
        const sortedWouldBe = [...wouldBeArr].map((item) => JSON.stringify(item)).sort();
        const sortedVersion = [...lastVersionArr].map((item) => JSON.stringify(item)).sort();

        if (!sortedWouldBe.every((item, i) => item === sortedVersion[i])) {
          isMatch = false;
          break;
        }
      } else {
        const sortedWouldBe = [...wouldBeArr].sort() as string[];
        const sortedVersion = [...lastVersionArr].sort() as string[];

        if (!sortedWouldBe.every((item, i) => item === sortedVersion[i])) {
          isMatch = false;
          break;
        }
      }
    }
    // Handle objects
    else if (typeof wouldBeValue === 'object' && wouldBeValue !== null) {
      const lastVersionObj =
        typeof lastVersionValue === 'object' && lastVersionValue !== null ? lastVersionValue : {};

      const wouldBeKeys = Object.keys(wouldBeValue as Record<string, unknown>);
      const lastVersionKeys = Object.keys(lastVersionObj as Record<string, unknown>);

      if (wouldBeKeys.length === 0 && lastVersionKeys.length === 0) {
        continue;
      }

      if (JSON.stringify(wouldBeValue) !== JSON.stringify(lastVersionObj)) {
        isMatch = false;
        break;
      }
    }
    // Handle primitive values
    else {
      if (wouldBeValue !== lastVersionValue) {
        if (
          typeof wouldBeValue === 'boolean' &&
          wouldBeValue === false &&
          lastVersionValue === undefined
        ) {
          continue;
        }
        if (
          typeof wouldBeValue === 'string' &&
          wouldBeValue === '' &&
          lastVersionValue === undefined
        ) {
          continue;
        }
        isMatch = false;
        break;
      }
    }
  }

  return isMatch ? lastVersion : null;
}

/**
 * Generates a hash of action metadata for version comparison.
 */
async function generateActionMetadataHash(
  actionIds: string[] | null | undefined,
  actions: Array<{ action_id: string; metadata: Record<string, unknown> | null }>,
): Promise<string> {
  if (!actionIds || actionIds.length === 0) {
    return '';
  }

  const actionMap = new Map<string, Record<string, unknown> | null>();
  actions.forEach((action) => {
    actionMap.set(action.action_id, action.metadata);
  });

  const sortedActionIds = [...actionIds].sort();

  const metadataString = sortedActionIds
    .map((actionFullId) => {
      const parts = actionFullId.split(actionDelimiter);
      const actionId = parts[1];

      const metadata = actionMap.get(actionId);
      if (!metadata) {
        return `${actionId}:null`;
      }

      const sortedKeys = Object.keys(metadata).sort();
      const metadataStr = sortedKeys
        .map((key) => `${key}:${JSON.stringify(metadata[key])}`)
        .join(',');
      return `${actionId}:{${metadataStr}}`;
    })
    .join(';');

  const encoder = new TextEncoder();
  const data = encoder.encode(metadataString);
  const hashBuffer = await crypto.webcrypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');

  return hashHex;
}

/** Extracts an id list from a `{$in: [...]}` filter clause or a bare scalar. */
function idListOf(value: unknown): string[] {
  if (value != null && typeof value === 'object' && '$in' in value) {
    const list = (value as { $in: unknown }).$in;
    return Array.isArray(list) ? list.map((v) => String(v)) : [];
  }
  return [String(value)];
}

/** True for a `{$in: [...]}` clause. */
function hasInClause(value: unknown): boolean {
  return value != null && typeof value === 'object' && '$in' in value;
}

/** Builds a single WHERE condition for one `agents` filter key (unsupported keys → `null`). */
function agentCondition(key: string, value: unknown): SQL | null {
  if (key === '$or' && Array.isArray(value)) {
    const clauses = value
      .map((sub) => {
        const subConds = agentConditions(sub as FilterQuery<IAgent>);
        return subConds.length > 0 ? (and(...subConds) as SQL) : null;
      })
      .filter((c): c is SQL => c != null);
    if (clauses.length === 0) {
      return null;
    }
    return clauses.reduce((acc, c) => sql`${acc} OR ${c}`);
  }

  if (key === 'id') {
    return hasInClause(value)
      ? inArray(agents.agentId, idListOf(value))
      : eq(agents.agentId, String(value));
  }

  if (key === '_id') {
    const ids = idListOf(value).filter(isUuid);
    if (hasInClause(value)) {
      return inArray(agents.id, ids);
    }
    return ids.length > 0 ? eq(agents.id, ids[0]) : sql`false`;
  }

  if (key === 'author') {
    const ids = idListOf(value).filter(isUuid);
    if (hasInClause(value)) {
      return inArray(agents.author, ids);
    }
    return ids.length > 0 ? eq(agents.author, ids[0]) : sql`false`;
  }

  if (key === 'category') {
    return eq(agents.category, String(value));
  }

  if (key === 'name') {
    return value instanceof RegExp
      ? sql`${agents.name} ~* ${value.source}`
      : eq(agents.name, String(value));
  }

  if (key === 'description') {
    return value instanceof RegExp
      ? sql`${agents.description} ~* ${value.source}`
      : eq(agents.description, String(value));
  }

  if (key === 'is_promoted') {
    if (value != null && typeof value === 'object' && '$ne' in value) {
      return sql`${agents.isPromoted} IS DISTINCT FROM ${(value as { $ne: unknown }).$ne}`;
    }
    return eq(agents.isPromoted, value === true);
  }

  if (key === 'mcpServerNames') {
    return sql`${String(value)} = ANY(${agents.mcpServerNames})`;
  }

  if (key.startsWith('tool_resources.') && key.endsWith('.file_ids')) {
    const resource = key.slice('tool_resources.'.length, -'.file_ids'.length);
    const path = sql`${agents.toolResources} #> array[${resource}, 'file_ids']::text[]`;
    if (hasInClause(value)) {
      const ids = idListOf(value);
      return sql`${path} ?| ${textArray(ids)}`;
    }
    return sql`${path} @> ${JSON.stringify(String(value))}::jsonb`;
  }

  return null;
}

/** Builds the full WHERE condition list for an `agents` filter (empty when filter is absent). */
function agentConditions(filter: FilterQuery<IAgent> | undefined | null): SQL[] {
  if (!filter) {
    return [];
  }
  const conds: SQL[] = [];
  for (const [key, value] of Object.entries(filter)) {
    const cond = agentCondition(key, value);
    if (cond) {
      conds.push(cond);
    }
  }
  return conds;
}

/** Builds a bound `text[]` array literal (drizzle spreads a bare `${array}`, breaking `::text[]` casts). */
function textArray(values: string[]): SQL {
  if (values.length === 0) {
    return sql`ARRAY[]::text[]`;
  }
  return sql`ARRAY[${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )}]::text[]`;
}

/** jsonb expression appending `fileId` to `tool_resources.<resource>.file_ids` if absent (path-initialised). */
function appendFileIdExpr(resource: string, fileId: string): SQL {
  const fileIdsPath = sql`array[${resource}, 'file_ids']::text[]`;
  const base = sql`jsonb_set(
    coalesce(${agents.toolResources}, '{}'::jsonb),
    array[${resource}]::text[],
    coalesce(${agents.toolResources} -> ${resource}, '{}'::jsonb) || jsonb_build_object(
      'file_ids',
      coalesce(${agents.toolResources} #> array[${resource}, 'file_ids']::text[], '[]'::jsonb)
    ),
    true
  )`;
  const value = sql`${JSON.stringify(fileId)}::jsonb`;
  return sql`jsonb_set(${base}, ${fileIdsPath},
    CASE WHEN (${base}) #> ${fileIdsPath} @> ${value}
         THEN (${base}) #> ${fileIdsPath}
         ELSE ((${base}) #> ${fileIdsPath}) || ${value}
    END, true)`;
}

/** jsonb expression removing `fileIds` from `base`'s `<resource>.file_ids` path (no-op when path absent). */
function removeFileIdsExpr(base: SQL, resource: string, fileIds: string[]): SQL {
  const fileIdsPath = sql`array[${resource}, 'file_ids']::text[]`;
  return sql`CASE WHEN (${base}) #> ${fileIdsPath} IS NULL THEN (${base})
    ELSE jsonb_set((${base}), ${fileIdsPath},
      coalesce(
        (SELECT jsonb_agg(e.value)
           FROM jsonb_array_elements_text((${base}) #> ${fileIdsPath}) e
          WHERE e.value <> ALL(${textArray(fileIds)})),
        '[]'::jsonb)
    )
  END`;
}

export interface AgentDeps {
  /** Removes all ACL permissions for a resource. Injected from PermissionService. */
  removeAllPermissions: (params: { resourceType: string; resourceId: unknown }) => Promise<void>;
  /** Gets actions. Created by createActionMethods. */
  getActions: (
    searchParams: FilterQuery<unknown>,
    includeSensitive?: boolean,
  ) => Promise<unknown[]>;
  /** Returns resource IDs solely owned by the given user. From createAclEntryMethods. */
  getSoleOwnedResourceIds: (
    userObjectId: string | Types.ObjectId,
    resourceTypes: string | string[],
  ) => Promise<Types.ObjectId[]>;
}

export function createAgentMethods(
  _mongoose: typeof import('mongoose'),
  deps: AgentDeps,
): {
  getAgent: (searchParameter: FilterQuery<IAgent>) => Promise<IAgent | null>;
  getAgentVersions: (searchParameter: FilterQuery<IAgent>) => Promise<IAgent['versions'] | null>;
  getAgentWithVersionCount: (
    searchParameter: FilterQuery<IAgent>,
  ) => Promise<(IAgent & { version: number }) | null>;
  getAgents: (searchParameter: FilterQuery<IAgent>) => Promise<IAgent[]>;
  createAgent: (agentData: Record<string, unknown>) => Promise<IAgent>;
  hasAgentWithMCPServerName: ({
    agentIds,
    serverName,
  }: {
    agentIds: Types.ObjectId[];
    serverName: string;
  }) => Promise<boolean>;
  getMCPServerNamesByAgentIds: (agentIds: Types.ObjectId[]) => Promise<string[]>;
  updateAgent: (
    searchParameter: FilterQuery<IAgent>,
    updateData: Record<string, unknown>,
    options?: {
      updatingUserId?: string | null;
      forceVersion?: boolean;
      skipVersioning?: boolean;
    },
  ) => Promise<IAgent | null>;
  deleteAgent: (searchParameter: FilterQuery<IAgent>) => Promise<IAgent | null>;
  deleteUserAgents: (userId: string) => Promise<void>;
  revertAgentVersion: (
    searchParameter: FilterQuery<IAgent>,
    versionIndex: number,
  ) => Promise<IAgent>;
  countPromotedAgents: () => Promise<number>;
  addAgentResourceFile: ({
    agent_id,
    tool_resource,
    file_id,
    updatingUserId,
  }: {
    agent_id: string;
    tool_resource: string;
    file_id: string;
    updatingUserId?: string;
  }) => Promise<IAgent>;
  getListAgentsByAccess: ({
    accessibleIds,
    otherParams,
    limit,
    after,
    includeSkillConfig,
  }: {
    accessibleIds?: Types.ObjectId[];
    otherParams?: Record<string, unknown>;
    limit?: number | null;
    after?: string | null;
    includeSkillConfig?: boolean;
  }) => Promise<{
    object: string;
    data: Array<Record<string, unknown>>;
    first_id: string | null;
    last_id: string | null;
    has_more: boolean;
    after: string | null;
  }>;
  removeAgentResourceFiles: ({
    agent_id,
    files,
  }: {
    agent_id: string;
    files: Array<{ tool_resource: string; file_id: string }>;
  }) => Promise<IAgent>;
  generateActionMetadataHash: typeof generateActionMetadataHash;
  removeAgentFromUserFavorites: (resourceId: string, userIds: string[]) => Promise<void>;
  removeAgentResourceFilesFromAllAgents: ({
    file_ids,
  }: {
    file_ids: string[];
  }) => Promise<{ matchedCount: number; modifiedCount: number }>;
} {
  const { removeAllPermissions, getActions, getSoleOwnedResourceIds } = deps;

  /**
   * Create an agent with the provided data.
   */
  async function createAgent(agentData: Record<string, unknown>): Promise<IAgent> {
    if (Array.isArray(agentData.skills) && agentData.skills.length > 0) {
      const prunedSkills = await filterExistingSkillIds(_mongoose, agentData.skills as string[]);
      agentData.skills = prunedSkills;
      /** Fail closed when pruning empties a non-empty allowlist — empty +
       *  enabled means the full catalog, and hygiene must never widen scope. */
      if (prunedSkills.length === 0) {
        agentData.skills_enabled = false;
      }
    }
    const { author: _author, ...versionData } = agentData;
    const timestamp = new Date();
    const versionEntry = { ...versionData, createdAt: timestamp, updatedAt: timestamp };

    const columns = mapContractToColumns(agentData);
    const values: AgentInsert = {
      ...columns,
      id: newId(),
      agentId: agentData.id as string,
      provider: agentData.provider as string,
      model: agentData.model as string,
      author: String(agentData.author),
      category: (agentData.category as string) || 'general',
      mcpServerNames: extractMCPServerNames(agentData.tools as string[] | undefined),
      versions: [versionEntry],
      tenantId: getInsertTenantId(),
    };

    const [row] = await getDb().insert(agents).values(values).returning();
    return toAgentDoc(row);
  }

  /**
   * Get an agent document based on the provided search parameter.
   */
  async function getAgent(searchParameter: FilterQuery<IAgent>): Promise<IAgent | null> {
    const rows = await getDb()
      .select()
      .from(agents)
      .where(and(...agentConditions(searchParameter)))
      .limit(1);
    return rows.length ? toAgentDoc(rows[0]) : null;
  }

  /**
   * Get an agent's version history only, without the rest of the document.
   * Returns an empty array when the agent exists but has no versions, or `null`
   * when no agent matches the search parameter.
   */
  async function getAgentVersions(
    searchParameter: FilterQuery<IAgent>,
  ): Promise<IAgent['versions'] | null> {
    const rows = await getDb()
      .select({ versions: agents.versions })
      .from(agents)
      .where(and(...agentConditions(searchParameter)))
      .limit(1);
    if (!rows.length) {
      return null;
    }
    return (rows[0].versions ?? []) as IAgent['versions'];
  }

  /**
   * Get an agent document with a `version` count, excluding the heavy `versions` array.
   * Used when loading the editor so large version histories aren't transferred eagerly.
   */
  async function getAgentWithVersionCount(
    searchParameter: FilterQuery<IAgent>,
  ): Promise<(IAgent & { version: number }) | null> {
    const rows = await getDb()
      .select()
      .from(agents)
      .where(and(...agentConditions(searchParameter)))
      .limit(1);
    if (!rows.length) {
      return null;
    }
    const versionsArr = (rows[0].versions ?? []) as unknown[];
    const doc = toAgentDoc(rows[0]) as IAgent & { version: number; versions?: unknown };
    doc.version = versionsArr.length;
    delete doc.versions;
    return doc;
  }

  /**
   * Get multiple agent documents based on the provided search parameters.
   */
  async function getAgents(searchParameter: FilterQuery<IAgent>): Promise<IAgent[]> {
    const rows = await getDb()
      .select()
      .from(agents)
      .where(and(...agentConditions(searchParameter)));
    return rows.map(toAgentDoc);
  }

  async function hasAgentWithMCPServerName({
    agentIds,
    serverName,
  }: {
    agentIds: Types.ObjectId[];
    serverName: string;
  }): Promise<boolean> {
    if (agentIds.length === 0) {
      return false;
    }
    const ids = agentIds.map(String).filter(isUuid);
    if (ids.length === 0) {
      return false;
    }
    const rows = await getDb()
      .select({ id: agents.id })
      .from(agents)
      .where(and(inArray(agents.id, ids), sql`${serverName} = ANY(${agents.mcpServerNames})`))
      .limit(1);
    return rows.length > 0;
  }

  async function getMCPServerNamesByAgentIds(agentIds: Types.ObjectId[]): Promise<string[]> {
    if (agentIds.length === 0) {
      return [];
    }
    const ids = agentIds.map(String).filter(isUuid);
    if (ids.length === 0) {
      return [];
    }
    const rows = await getDb()
      .select({ mcpServerNames: agents.mcpServerNames })
      .from(agents)
      .where(
        and(
          inArray(agents.id, ids),
          sql`coalesce(array_length(${agents.mcpServerNames}, 1), 0) > 0`,
        ),
      );

    const serverNames = new Set<string>();
    for (const row of rows) {
      for (const serverName of row.mcpServerNames ?? []) {
        serverNames.add(serverName);
      }
    }
    return Array.from(serverNames);
  }

  /**
   * Update an agent with new data without overwriting existing properties.
   * When an agent is updated, a copy of the current state is saved to the versions array.
   */
  async function updateAgent(
    searchParameter: FilterQuery<IAgent>,
    updateData: Record<string, unknown>,
    options: {
      updatingUserId?: string | null;
      forceVersion?: boolean;
      skipVersioning?: boolean;
    } = {},
  ): Promise<IAgent | null> {
    const { updatingUserId = null, forceVersion = false, skipVersioning = false } = options;

    const push = updateData.$push as Record<string, unknown> | undefined;
    const pull = updateData.$pull;
    const addToSet = updateData.$addToSet as Record<string, unknown> | undefined;
    const directUpdates: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(updateData)) {
      if (key !== '$push' && key !== '$pull' && key !== '$addToSet') {
        directUpdates[key] = value;
      }
    }

    const conds = agentConditions(searchParameter);
    const currentRows = await getDb()
      .select()
      .from(agents)
      .where(and(...conds))
      .limit(1);
    const currentRow = currentRows[0];

    let versionEntry: Record<string, unknown> | null = null;
    let shouldCreateVersion = false;

    if (currentRow) {
      const fields = agentDocFields(currentRow);
      const versionData = toVersionData(fields);
      const currentActions = fields.actions as string[] | undefined;
      const currentVersions = (currentRow.versions ?? []) as Record<string, unknown>[];

      /** Self-heal: drop allowlist ids whose skill doc no longer exists; fail closed on empty. */
      if (Array.isArray(directUpdates.skills) && directUpdates.skills.length > 0) {
        const prunedSkills = await filterExistingSkillIds(
          _mongoose,
          directUpdates.skills as string[],
        );
        directUpdates.skills = prunedSkills;
        updateData.skills = prunedSkills;
        if (prunedSkills.length === 0) {
          directUpdates.skills_enabled = false;
          updateData.skills_enabled = false;
        }
      }

      // Sync mcpServerNames when tools are updated
      if (directUpdates.tools !== undefined) {
        const mcpServerNames = extractMCPServerNames(directUpdates.tools as string[]);
        directUpdates.mcpServerNames = mcpServerNames;
        updateData.mcpServerNames = mcpServerNames;
      }

      let actionsHash: string | null = null;
      if (currentActions && currentActions.length > 0) {
        const actionIds = currentActions
          .map((action: string) => action.split(actionDelimiter)[1])
          .filter(Boolean);
        if (actionIds.length > 0) {
          try {
            const actions = await getActions({ action_id: { $in: actionIds } }, true);
            actionsHash = await generateActionMetadataHash(
              currentActions,
              actions as Array<{ action_id: string; metadata: Record<string, unknown> | null }>,
            );
          } catch (error) {
            logger.error('Error fetching actions for hash generation:', error);
          }
        }
      }

      shouldCreateVersion =
        !skipVersioning &&
        (forceVersion || Object.keys(directUpdates).length > 0 || !!push || !!pull || !!addToSet);

      if (shouldCreateVersion) {
        const duplicateVersion = isDuplicateVersion(
          updateData,
          versionData,
          currentVersions,
          actionsHash,
        );
        if (duplicateVersion && !forceVersion) {
          const doc = toAgentDoc(currentRow) as IAgent & { version?: number };
          doc.version = currentVersions.length;
          return doc;
        }
      }

      versionEntry = { ...versionData, ...directUpdates, updatedAt: new Date() };
      if (actionsHash) {
        versionEntry.actionsHash = actionsHash;
      }
      if (updatingUserId) {
        versionEntry.updatedBy = updatingUserId;
      }
    }

    const setSource = mapContractToColumns(directUpdates) as PgUpdateSetSource<typeof agents>;

    if (push && push.tools !== undefined) {
      const values = pushValues(push.tools);
      setSource.tools = sql`coalesce(${agents.tools}, '{}'::text[]) || ${textArray(values)}`;
    }

    if (addToSet && 'tools' in addToSet) {
      const value = String(addToSet.tools);
      setSource.tools = sql`CASE WHEN ${value} = ANY(coalesce(${agents.tools}, '{}'::text[]))
        THEN coalesce(${agents.tools}, '{}'::text[])
        ELSE coalesce(${agents.tools}, '{}'::text[]) || ${textArray([value])} END`;
    }

    if (addToSet) {
      for (const [key, value] of Object.entries(addToSet)) {
        if (key.startsWith('tool_resources.') && key.endsWith('.file_ids')) {
          const resource = key.slice('tool_resources.'.length, -'.file_ids'.length);
          setSource.toolResources = appendFileIdExpr(resource, String(value));
        }
      }
    }

    if (shouldCreateVersion && versionEntry) {
      setSource.versions = sql`${agents.versions} || ${JSON.stringify([versionEntry])}::jsonb`;
    }

    setSource.updatedAt = new Date();

    const updated = await getDb()
      .update(agents)
      .set(setSource)
      .where(and(...conds))
      .returning();
    return updated.length ? toAgentDoc(updated[0]) : null;
  }

  /**
   * Modifies an agent with the resource file id.
   */
  async function addAgentResourceFile({
    agent_id,
    tool_resource,
    file_id,
    updatingUserId,
  }: {
    agent_id: string;
    tool_resource: string;
    file_id: string;
    updatingUserId?: string;
  }): Promise<IAgent> {
    const searchParameter = { id: agent_id };
    const agent = await getAgent(searchParameter);
    if (!agent) {
      throw new Error('Agent not found for adding resource file');
    }
    const fileIdsPath = `tool_resources.${tool_resource}.file_ids`;
    const updatedAgent = await updateAgent(
      searchParameter,
      { $addToSet: { tools: tool_resource, [fileIdsPath]: file_id } },
      { updatingUserId },
    );
    if (updatedAgent) {
      return updatedAgent;
    }
    throw new Error('Agent not found for adding resource file');
  }

  /**
   * Removes multiple resource files from an agent using an atomic jsonb rewrite.
   */
  async function removeAgentResourceFiles({
    agent_id,
    files,
  }: {
    agent_id: string;
    files: Array<{ tool_resource: string; file_id: string }>;
  }): Promise<IAgent> {
    const filesByResource = files.reduce(
      (acc: Record<string, string[]>, { tool_resource, file_id }) => {
        if (!acc[tool_resource]) {
          acc[tool_resource] = [];
        }
        acc[tool_resource].push(file_id);
        return acc;
      },
      {},
    );

    const resources = Object.entries(filesByResource);
    if (resources.length === 0) {
      const rows = await getDb().select().from(agents).where(eq(agents.agentId, agent_id)).limit(1);
      if (!rows.length) {
        throw new Error('Agent not found for removing resource files');
      }
      return toAgentDoc(rows[0]);
    }

    let expr: SQL = sql`${agents.toolResources}`;
    for (const [resource, fileIds] of resources) {
      expr = removeFileIdsExpr(expr, resource, fileIds);
    }

    const updated = await getDb()
      .update(agents)
      .set({ toolResources: expr })
      .where(eq(agents.agentId, agent_id))
      .returning();

    if (!updated.length) {
      throw new Error('Agent not found for removing resource files');
    }
    return toAgentDoc(updated[0]);
  }

  /**
   * Removes the given file_ids from every agent's `tool_resources.*.file_ids`
   * so file deletion cannot leave orphaned stubs behind (see issue #12776).
   */
  async function removeAgentResourceFilesFromAllAgents({
    file_ids,
  }: {
    file_ids: string[];
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    if (!file_ids || file_ids.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    let expr: SQL = sql`${agents.toolResources}`;
    for (const key of TOOL_RESOURCE_KEYS) {
      expr = removeFileIdsExpr(expr, key, file_ids);
    }

    const referencesClauses = TOOL_RESOURCE_KEYS.map(
      (key) =>
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${agents.toolResources} #> array[${key}, 'file_ids']::text[]) e WHERE e.value = ANY(${textArray(file_ids)}))`,
    );
    const referencesAny = referencesClauses.reduce((acc, c) => sql`${acc} OR ${c}`);

    const updated = await getDb()
      .update(agents)
      .set({ toolResources: expr })
      .where(referencesAny)
      .returning({ id: agents.id });

    return { matchedCount: updated.length, modifiedCount: updated.length };
  }

  /**
   * Deletes an agent based on the provided search parameter.
   */
  async function deleteAgent(searchParameter: FilterQuery<IAgent>): Promise<IAgent | null> {
    const deleted = await getDb()
      .delete(agents)
      .where(and(...agentConditions(searchParameter)))
      .returning();
    const agent = deleted[0];
    if (!agent) {
      return null;
    }

    await Promise.all([
      removeAllPermissions({ resourceType: ResourceType.AGENT, resourceId: agent.id }),
      removeAllPermissions({ resourceType: ResourceType.REMOTE_AGENT, resourceId: agent.id }),
    ]);

    try {
      await removeAgentsFromEdges([agent.agentId]);
    } catch (error) {
      logger.error('[deleteAgent] Error removing agent from handoff edges', error);
    }
    try {
      await removeAgentsFromFavorites([agent.agentId]);
    } catch (error) {
      logger.error('[deleteAgent] Error removing agent from user favorites', error);
    }

    return toAgentDoc(agent);
  }

  /** Removes handoff edges pointing to any of `agentIds` from every referencing agent. */
  async function removeAgentsFromEdges(agentIds: string[]): Promise<void> {
    await getDb()
      .update(agents)
      .set({
        edges: sql`coalesce((SELECT jsonb_agg(e) FROM jsonb_array_elements(${agents.edges}) e WHERE e->>'to' <> ALL(${textArray(agentIds)})), '[]'::jsonb)`,
      })
      .where(
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${agents.edges}) e WHERE e->>'to' = ANY(${textArray(agentIds)}))`,
      );
  }

  /** Removes any favorite entry referencing `agentIds` from users' `favorites` (optionally scoped). */
  async function removeAgentsFromFavorites(agentIds: string[], userIds?: string[]): Promise<void> {
    const referencing = sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${users.favorites}) e WHERE e->>'agentId' = ANY(${textArray(agentIds)}))`;
    const where =
      userIds && userIds.length > 0
        ? and(inArray(users.id, userIds.filter(isUuid)), referencing)
        : referencing;
    await getDb()
      .update(users)
      .set({
        favorites: sql`coalesce((SELECT jsonb_agg(e) FROM jsonb_array_elements(${users.favorites}) e WHERE e->>'agentId' IS NULL OR e->>'agentId' <> ALL(${textArray(agentIds)})), '[]'::jsonb)`,
      })
      .where(where);
  }

  /**
   * Deletes agents solely owned by the user and cleans up their ACLs. Agents with other owners are
   * left intact. Also handles legacy (pre-ACL) agents that only have the author field set.
   */
  async function deleteUserAgents(userId: string): Promise<void> {
    if (!isUuid(userId)) {
      return;
    }
    try {
      const soleOwnedIds = (
        await getSoleOwnedResourceIds(userId, [ResourceType.AGENT, ResourceType.REMOTE_AGENT])
      ).map(String);

      const authoredAgents = await getDb()
        .select({ id: agents.id, agentId: agents.agentId })
        .from(agents)
        .where(eq(agents.author, userId));

      const authoredInternalIds = authoredAgents.map((a) => a.id);
      const migratedEntries =
        authoredInternalIds.length > 0
          ? await getDb()
              .select({ resourceId: aclEntries.resourceId })
              .from(aclEntries)
              .where(
                and(
                  inArray(aclEntries.resourceType, [ResourceType.AGENT, ResourceType.REMOTE_AGENT]),
                  inArray(aclEntries.resourceId, authoredInternalIds),
                ),
              )
          : [];
      const migratedIds = new Set(migratedEntries.map((e) => e.resourceId));
      const legacyAgents = authoredAgents.filter((a) => !migratedIds.has(a.id));

      const soleOwnedAgents =
        soleOwnedIds.length > 0
          ? await getDb()
              .select({ id: agents.id, agentId: agents.agentId })
              .from(agents)
              .where(inArray(agents.id, soleOwnedIds))
          : [];

      const byInternalId = new Map<string, string>();
      for (const a of [...soleOwnedAgents, ...legacyAgents]) {
        byInternalId.set(a.id, a.agentId);
      }
      if (byInternalId.size === 0) {
        return;
      }

      const internalIds = [...byInternalId.keys()];
      const agentIds = [...byInternalId.values()];

      await getDb()
        .delete(aclEntries)
        .where(
          and(
            inArray(aclEntries.resourceType, [ResourceType.AGENT, ResourceType.REMOTE_AGENT]),
            inArray(aclEntries.resourceId, internalIds),
          ),
        );

      try {
        await removeAgentsFromEdges(agentIds);
      } catch (error) {
        logger.error('[deleteUserAgents] Error removing agents from handoff edges', error);
      }
      try {
        await removeAgentsFromFavorites(agentIds);
      } catch (error) {
        logger.error('[deleteUserAgents] Error removing agents from user favorites', error);
      }

      await getDb().delete(agents).where(inArray(agents.id, internalIds));
    } catch (error) {
      logger.error('[deleteUserAgents] General error:', error);
    }
  }

  /**
   * Get agents by accessible IDs with cursor pagination. Defaults to a 100-page
   * limit (max 1000); pass `limit: null` to opt out entirely.
   */
  async function getListAgentsByAccess({
    accessibleIds = [],
    otherParams = {},
    limit = 100,
    after = null,
    includeSkillConfig = false,
  }: {
    accessibleIds?: Types.ObjectId[];
    otherParams?: Record<string, unknown>;
    limit?: number | null;
    after?: string | null;
    includeSkillConfig?: boolean;
  }): Promise<{
    object: string;
    data: Array<Record<string, unknown>>;
    first_id: string | null;
    last_id: string | null;
    has_more: boolean;
    after: string | null;
  }> {
    const isPaginated = limit !== null && limit !== undefined;
    const normalizedLimit = isPaginated
      ? Math.min(Math.max(1, parseInt(String(limit)) || 20), 1000)
      : null;

    const ids = accessibleIds.map(String).filter(isUuid);
    const conds: SQL[] = [inArray(agents.id, ids), ...agentConditions(otherParams)];

    if (after) {
      try {
        const cursor = JSON.parse(Buffer.from(after, 'base64').toString('utf8')) as {
          updatedAt: string;
          _id: string;
        };
        const cursorDate = new Date(cursor.updatedAt);
        conds.push(
          sql`(${agents.updatedAt} < ${cursorDate} OR (${agents.updatedAt} = ${cursorDate} AND ${agents.id} > ${cursor._id}))`,
        );
      } catch (error) {
        logger.warn('Invalid cursor:', (error as Error).message);
      }
    }

    const selection = {
      id: agents.id,
      agentId: agents.agentId,
      name: agents.name,
      avatar: agents.avatar,
      author: agents.author,
      description: agents.description,
      conversationStarters: agents.conversationStarters,
      updatedAt: agents.updatedAt,
      category: agents.category,
      supportContact: agents.supportContact,
      isPromoted: agents.isPromoted,
      skills: agents.skills,
      skillsEnabled: agents.skillsEnabled,
    };

    let query = getDb()
      .select(selection)
      .from(agents)
      .where(and(...conds))
      .orderBy(sql`${agents.updatedAt} DESC`, sql`${agents.id} ASC`)
      .$dynamic();
    if (isPaginated && normalizedLimit) {
      query = query.limit(normalizedLimit + 1);
    }

    const rows = await query;

    const hasMore = isPaginated && normalizedLimit ? rows.length > normalizedLimit : false;
    const pageRows = isPaginated && normalizedLimit ? rows.slice(0, normalizedLimit) : rows;

    const data = pageRows.map((row) => {
      const doc: Record<string, unknown> = stripNulls({
        _id: row.id,
        id: row.agentId,
        name: row.name,
        avatar: row.avatar,
        author: row.author,
        description: row.description,
        conversation_starters: row.conversationStarters,
        updatedAt: row.updatedAt,
        category: row.category,
        support_contact: row.supportContact,
        is_promoted: row.isPromoted,
      });
      if (includeSkillConfig) {
        doc.skills = row.skills;
        doc.skills_enabled = row.skillsEnabled;
      }
      return doc;
    });

    let nextCursor: string | null = null;
    if (isPaginated && hasMore && data.length > 0 && normalizedLimit) {
      const lastRow = rows[normalizedLimit - 1];
      nextCursor = Buffer.from(
        JSON.stringify({ updatedAt: lastRow.updatedAt.toISOString(), _id: lastRow.id }),
      ).toString('base64');
    }

    return {
      object: 'list',
      data,
      first_id: data.length > 0 ? (data[0].id as string) : null,
      last_id: data.length > 0 ? (data[data.length - 1].id as string) : null,
      has_more: hasMore,
      after: nextCursor,
    };
  }

  /**
   * Reverts an agent to a specific version in its version history.
   */
  async function revertAgentVersion(
    searchParameter: FilterQuery<IAgent>,
    versionIndex: number,
  ): Promise<IAgent> {
    const conds = agentConditions(searchParameter);
    const rows = await getDb()
      .select()
      .from(agents)
      .where(and(...conds))
      .limit(1);
    const row = rows[0];
    if (!row) {
      throw new Error('Agent not found');
    }

    const versionsArr = (row.versions ?? []) as Record<string, unknown>[];
    if (!versionsArr[versionIndex]) {
      throw new Error(`Version ${versionIndex} not found`);
    }

    const revertToVersion = { ...versionsArr[versionIndex] };
    delete revertToVersion._id;
    delete revertToVersion.id;
    delete revertToVersion.versions;
    delete revertToVersion.author;
    delete revertToVersion.updatedBy;

    /** Version snapshots can predate skill deletions; re-prune dangling allowlist ids. */
    if (Array.isArray(revertToVersion.skills) && revertToVersion.skills.length > 0) {
      const prunedSkills = await filterExistingSkillIds(
        _mongoose,
        revertToVersion.skills as string[],
      );
      revertToVersion.skills = prunedSkills;
      if (prunedSkills.length === 0) {
        revertToVersion.skills_enabled = false;
      }
    }

    const setSource = mapContractToColumns(revertToVersion) as PgUpdateSetSource<typeof agents>;
    setSource.updatedAt = new Date();

    const updated = await getDb()
      .update(agents)
      .set(setSource)
      .where(and(...conds))
      .returning();
    if (!updated.length) {
      throw new Error('Agent not found');
    }
    return toAgentDoc(updated[0]);
  }

  /**
   * Counts the number of promoted agents.
   */
  async function countPromotedAgents(): Promise<number> {
    const rows = await getDb()
      .select({ count: sql<number>`count(*)::int` })
      .from(agents)
      .where(eq(agents.isPromoted, true));
    return rows[0]?.count ?? 0;
  }

  /** Removes an agent from the favorites of specified users. */
  async function removeAgentFromUserFavorites(
    resourceId: string,
    userIds: string[],
  ): Promise<void> {
    if (!isUuid(resourceId)) {
      return;
    }
    const rows = await getDb()
      .select({ agentId: agents.agentId })
      .from(agents)
      .where(eq(agents.id, resourceId))
      .limit(1);
    if (!rows.length) {
      return;
    }
    await removeAgentsFromFavorites([rows[0].agentId], userIds);
  }

  return {
    getAgent,
    getAgentVersions,
    getAgentWithVersionCount,
    getAgents,
    createAgent,
    hasAgentWithMCPServerName,
    getMCPServerNamesByAgentIds,
    updateAgent,
    deleteAgent,
    deleteUserAgents,
    revertAgentVersion,
    countPromotedAgents,
    addAgentResourceFile,
    getListAgentsByAccess,
    removeAgentResourceFiles,
    generateActionMetadataHash,
    removeAgentFromUserFavorites,
    removeAgentResourceFilesFromAllAgents,
  };
}

/** Normalises a Mongo `$push` value (scalar or `{$each: [...]}`) to a text[] parameter. */
function pushValues(value: unknown): string[] {
  if (value != null && typeof value === 'object' && '$each' in value) {
    const each = (value as { $each: unknown }).$each;
    return Array.isArray(each) ? each.map(String) : [];
  }
  if (Array.isArray(value)) {
    return value.map(String);
  }
  return [String(value)];
}

export type AgentMethods = ReturnType<typeof createAgentMethods>;
