import { and, eq, sql } from 'drizzle-orm';

import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { TPreset } from 'librechat-data-provider';
import type { SQL } from 'drizzle-orm';
import type { DeleteResultSummary } from '~/types';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { presets } from '~/db/schema';
import logger from '~/config/winston';

/** Lean read/write contract for a preset — flat shape (settings bag merged to top level). */
export interface IPreset {
  _id?: string;
  presetId?: string;
  user?: string | null;
  title?: string;
  order?: number;
  defaultPreset?: boolean;
  tools?: (string | { pluginKey?: string })[];
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
  [key: string]: unknown;
}

/** Filter accepted by the list/delete methods (Mongo `{ ...filter, user }`). */
export interface PresetFilter {
  presetId?: string;
  defaultPreset?: boolean;
}

type PresetRow = typeof presets.$inferSelect;
type PresetInsert = typeof presets.$inferInsert;
/** INSERT payload that also permits a raw `SQL` value for the `settings` JSONB column. */
type PresetInsertValue = Omit<PresetInsert, 'settings'> & { settings?: TPreset | SQL | null };

/** A UUID string — guards `uuid` columns against invalid-cast errors before querying. */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a mapped PG row (plain object with string ids) is
 * presented as the frozen client-contract type.
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Client-contract field → promoted column. Everything else in a payload goes to `settings`. */
const NORMALIZED = new Set(['title', 'order', 'defaultPreset']);

/** Keys never persisted to `settings` — identity, refs, timestamps, promoted columns. */
const IGNORED_KEYS = new Set([
  '_id',
  '__v',
  'id',
  'user',
  'presetId',
  'newPresetId',
  'createdAt',
  'updatedAt',
  'tenantId',
]);

interface SplitPayload {
  columns: Partial<PresetInsert>;
  settings: Record<string, unknown>;
}

/** Partitions a save payload into promoted column values and the `settings` JSONB remainder. */
function splitPayload(data: Record<string, unknown>): SplitPayload {
  const columns: Partial<PresetInsert> = {};
  const settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === 'title') {
      columns.title = value as string;
      continue;
    }
    if (key === 'order') {
      columns.order = value as number;
      continue;
    }
    if (NORMALIZED.has(key) || IGNORED_KEYS.has(key)) {
      continue;
    }
    settings[key] = value;
  }
  return { columns, settings };
}

/** Normalizes a `tools` array of strings / `{ pluginKey }` objects to plugin-key strings. */
function normalizeTools(tools: unknown): string[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  return tools
    .map((tool) =>
      typeof tool === 'object' && tool && 'pluginKey' in tool ? tool.pluginKey : tool,
    )
    .filter((toolName): toolName is string => typeof toolName === 'string');
}

/**
 * Maps a `presets` row to a lean, Mongo-parity document: `settings` merged under the promoted
 * columns (columns win), `id`→`_id`, `user_id`→`user`, `null`s dropped.
 */
function toPresetDoc(row: PresetRow): IPreset {
  const settings = (row.settings ?? {}) as Record<string, unknown>;
  return toLean<IPreset>(
    stripNulls({
      ...settings,
      _id: row.id,
      presetId: row.presetId,
      user: row.userId,
      title: row.title,
      defaultPreset: row.defaultPreset,
      order: row.order,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Builds the `settings` merge expression for an UPDATE: existing bag right-merged with the new. */
function settingsMergeExpr(settings: Record<string, unknown>): SQL {
  return sql`coalesce(${presets.settings}, '{}'::jsonb) || ${JSON.stringify(settings)}::jsonb`;
}

export function createPresetMethods(_mongoose: typeof import('mongoose')): {
  getPreset: (user: string, presetId: string) => Promise<IPreset | { message: string } | null>;
  getPresets: (user: string, filter?: PresetFilter) => Promise<IPreset[] | { message: string }>;
  savePreset: (
    user: string,
    {
      presetId,
      newPresetId,
      defaultPreset,
      ...preset
    }: {
      presetId?: string;
      newPresetId?: string;
      defaultPreset?: boolean;
      [key: string]: unknown;
    },
  ) => Promise<IPreset | { message: string }>;
  deletePresets: (user: string, filter?: PresetFilter) => Promise<DeleteResultSummary>;
} {
  /** Retrieves a single preset by user and presetId. */
  async function getPreset(
    user: string,
    presetId: string,
  ): Promise<IPreset | { message: string } | null> {
    try {
      if (!isUuid(presetId)) {
        return null;
      }
      const rows = await getDb()
        .select()
        .from(presets)
        .where(and(eq(presets.userId, user), eq(presets.presetId, presetId)))
        .limit(1);
      return rows.length ? toPresetDoc(rows[0]) : null;
    } catch (error) {
      logger.error('[getPreset] Error getting single preset', error);
      return { message: 'Error getting single preset' };
    }
  }

  /** Retrieves all presets for a user, sorted by order (nulls last) then updatedAt desc. */
  async function getPresets(
    user: string,
    filter: PresetFilter = {},
  ): Promise<IPreset[] | { message: string }> {
    try {
      const conds: SQL[] = [eq(presets.userId, user)];
      if (filter.presetId !== undefined) {
        if (!isUuid(filter.presetId)) {
          return [];
        }
        conds.push(eq(presets.presetId, filter.presetId));
      }
      if (filter.defaultPreset !== undefined) {
        conds.push(eq(presets.defaultPreset, filter.defaultPreset));
      }
      const rows = await getDb()
        .select()
        .from(presets)
        .where(and(...conds))
        .orderBy(sql`${presets.order} asc nulls last`, sql`${presets.updatedAt} desc`);
      return rows.map(toPresetDoc);
    } catch (error) {
      logger.error('[getPresets] Error getting presets', error);
      return { message: 'Error retrieving presets' };
    }
  }

  /**
   * Saves a preset, handling default-preset promotion and tool normalization. The upsert guards
   * cross-user overwrite with `ON CONFLICT (preset_id, tenant_id) DO UPDATE ... WHERE
   * presets.user_id = excluded.user_id`; a conflicting row owned by another user yields 0 rows,
   * which is surfaced as a conflict error (p2-schema §3), never a silent overwrite.
   */
  async function savePreset(
    user: string,
    {
      presetId,
      newPresetId,
      defaultPreset,
      ...preset
    }: {
      presetId?: string;
      newPresetId?: string;
      defaultPreset?: boolean;
      [key: string]: unknown;
    },
  ): Promise<IPreset | { message: string }> {
    try {
      const { user: _unusedUser, ...cleanPreset } = preset;
      if (cleanPreset.tools !== undefined) {
        cleanPreset.tools = normalizeTools(cleanPreset.tools);
      }

      const { columns, settings } = splitPayload(cleanPreset);

      if (defaultPreset) {
        columns.defaultPreset = true;
        columns.order = 0;
        await getDb()
          .update(presets)
          .set({ defaultPreset: null, order: null, updatedAt: new Date() })
          .where(
            and(
              eq(presets.userId, user),
              eq(presets.defaultPreset, true),
              presetId ? sql`${presets.presetId} <> ${presetId}` : sql`true`,
            ),
          );
      } else if (defaultPreset === false) {
        columns.defaultPreset = null;
        columns.order = null;
      }

      const settingsHasKeys = Object.keys(settings).length > 0;
      const renaming = newPresetId != null && newPresetId !== presetId;
      const persistedPresetId = newPresetId || presetId;
      if (!persistedPresetId) {
        return { message: 'Error saving preset' };
      }

      const updateSet: PgUpdateSetSource<typeof presets> = { ...columns, updatedAt: new Date() };
      if (settingsHasKeys) {
        updateSet.settings = settingsMergeExpr(settings);
      }

      let row: PresetRow | undefined;

      if (renaming && presetId) {
        const renameSet: PgUpdateSetSource<typeof presets> = {
          ...updateSet,
          presetId: persistedPresetId,
        };
        const updated = await getDb()
          .update(presets)
          .set(renameSet)
          .where(and(eq(presets.userId, user), eq(presets.presetId, presetId)))
          .returning();
        row = updated[0];
      }

      if (!row) {
        const insertValues: PresetInsertValue = {
          ...columns,
          id: newId(),
          presetId: persistedPresetId,
          userId: user,
          tenantId: getInsertTenantId(),
        };
        if (settingsHasKeys) {
          insertValues.settings = sql`${JSON.stringify(settings)}::jsonb`;
        }
        const inserted = await getDb()
          .insert(presets)
          .values(insertValues)
          .onConflictDoUpdate({
            target: [presets.presetId, presets.tenantId],
            set: updateSet,
            setWhere: eq(presets.userId, user),
          })
          .returning();
        row = inserted[0];
      }

      if (!row) {
        throw new Error(`Preset ${persistedPresetId} is owned by another user`);
      }

      return toPresetDoc(row);
    } catch (error) {
      logger.error('[savePreset] Error saving preset', error);
      return { message: 'Error saving preset' };
    }
  }

  /** Deletes presets matching the given filter for a user. */
  async function deletePresets(
    user: string,
    filter: PresetFilter = {},
  ): Promise<DeleteResultSummary> {
    const conds: SQL[] = [eq(presets.userId, user)];
    if (filter.presetId !== undefined) {
      if (!isUuid(filter.presetId)) {
        return { acknowledged: true, deletedCount: 0 };
      }
      conds.push(eq(presets.presetId, filter.presetId));
    }
    if (filter.defaultPreset !== undefined) {
      conds.push(eq(presets.defaultPreset, filter.defaultPreset));
    }
    const result = await getDb()
      .delete(presets)
      .where(and(...conds));
    return { acknowledged: true, deletedCount: result.rowCount ?? 0 };
  }

  return {
    getPreset,
    getPresets,
    savePreset,
    deletePresets,
  };
}

export type PresetMethods = ReturnType<typeof createPresetMethods>;
