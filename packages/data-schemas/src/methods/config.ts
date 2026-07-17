import { and, asc, eq, or, sql } from 'drizzle-orm';
import { PrincipalType, PrincipalModel } from 'librechat-data-provider';

import type { TCustomConfig } from 'librechat-data-provider';
import type { SQL } from 'drizzle-orm';
import type { Types } from 'mongoose';
import type { IConfig } from '~/types';
import type { DbClient } from '~/db';

import { getDb, getInsertTenantId, stripNulls } from '~/db';
import { BASE_CONFIG_PRINCIPAL_ID } from '~/admin/capabilities';
import { escapeRegExp } from '~/utils/string';
import { configs } from '~/db/schema';

type ConfigRow = typeof configs.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape here and
 * presented as the P0 client-contract type (a plain object with string ids at runtime).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `configs` row to the lean {@link IConfig} read contract (`id`→`_id`, drops `null`s). */
function toConfigDoc(row: ConfigRow): IConfig {
  return toLean<IConfig>(
    stripNulls({
      _id: row.id,
      principalType: row.principalType,
      principalId: row.principalId,
      principalModel: row.principalModel,
      priority: row.priority,
      overrides: row.overrides as Partial<TCustomConfig>,
      tombstones: row.tombstones,
      isActive: row.isActive,
      configVersion: row.configVersion,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Postgres `text[]` literal from an array of plain strings (`['a','b']` → `{"a","b"}`). */
function textArrayLiteral(values: string[]): string {
  return `{${values.map((v) => `"${v.replace(/(["\\])/g, '\\$1')}"`).join(',')}}`;
}

/** Postgres `text[]` path literal from a dot-path (`'a.b'` → `{"a","b"}`). */
function pathLiteral(fieldPath: string): string {
  return textArrayLiteral(fieldPath.split('.'));
}

/**
 * For a patched leaf path, the set of tombstone paths (the leaf plus its ancestors, minus the
 * root section) whose presence would suppress the patched value and must therefore be cleared.
 */
function getTombstonePathsToClear(fieldPath: string): string[] {
  const parts = fieldPath.split('.');
  if (parts.length <= 1) {
    return [fieldPath];
  }
  return parts.slice(1).map((_, index) => parts.slice(0, index + 2).join('.'));
}

/** POSIX regex source matching a dot-path and all of its descendants (`a.b`, `a.b.c`, …). */
function pathAndDescendantsRegexSource(fieldPath: string): string {
  return `^${escapeRegExp(fieldPath)}(\\.|$)`;
}

/**
 * Deep-sets each `overrides.<path>` leaf onto `base` (Mongo dotted-`$set` parity). `jsonb_set` will
 * not create missing intermediate objects, so each ancestor is first `COALESCE`d into place; sibling
 * keys are preserved.
 */
function buildOverridesExpression(base: SQL, fields: Record<string, unknown>): SQL {
  let expr = base;
  for (const [path, value] of Object.entries(fields)) {
    const parts = path.split('.');
    for (let depth = 1; depth < parts.length; depth += 1) {
      const prefix = textArrayLiteral(parts.slice(0, depth));
      expr = sql`jsonb_set(${expr}, ${prefix}::text[], COALESCE(${expr} #> ${prefix}::text[], '{}'::jsonb), true)`;
    }
    expr = sql`jsonb_set(${expr}, ${textArrayLiteral(parts)}::text[], ${JSON.stringify(value)}::jsonb, true)`;
  }
  return expr;
}

/** Predicate for the `expectEmpty` guard: no overrides set and no tombstones present. */
function emptyDocCondition(): SQL {
  return sql`${configs.overrides} = '{}'::jsonb AND cardinality(${configs.tombstones}) = 0`;
}

/** Base predicate identifying a principal's single config row (unique per principal per tenant). */
function principalCondition(principalType: PrincipalType, principalId: string): SQL {
  return and(eq(configs.principalType, principalType), eq(configs.principalId, principalId)) as SQL;
}

export function createConfigMethods(_mongoose: typeof import('mongoose')): {
  listAllConfigs: (filter?: { isActive?: boolean }, db?: DbClient) => Promise<IConfig[]>;
  findConfigByPrincipal: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    options?: { includeInactive?: boolean },
    db?: DbClient,
  ) => Promise<IConfig | null>;
  getApplicableConfigs: (
    principals?: Array<{ principalType: string; principalId?: string | Types.ObjectId }>,
    db?: DbClient,
  ) => Promise<IConfig[]>;
  upsertConfig: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    overrides: Partial<TCustomConfig>,
    priority: number,
    db?: DbClient,
    options?: { expectEmpty?: boolean; preservePriority?: boolean },
  ) => Promise<IConfig | null>;
  patchConfigFields: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fields: Record<string, unknown>,
    priority: number,
    db?: DbClient,
  ) => Promise<IConfig | null>;
  tombstoneConfigField: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fieldPath: string,
    priority: number,
    db?: DbClient,
  ) => Promise<IConfig | null>;
  unsetConfigField: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    fieldPath: string,
    db?: DbClient,
  ) => Promise<IConfig | null>;
  deleteConfig: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    db?: DbClient,
    options?: { expectEmpty?: boolean },
  ) => Promise<IConfig | null>;
  toggleConfigActive: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    isActive: boolean,
    db?: DbClient,
    options?: { expectEmpty?: boolean },
  ) => Promise<IConfig | null>;
} {
  async function findConfigByPrincipal(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    options?: { includeInactive?: boolean },
    db: DbClient = getDb(),
  ): Promise<IConfig | null> {
    const conds = [principalCondition(principalType, String(principalId))];
    if (!options?.includeInactive) {
      conds.push(eq(configs.isActive, true));
    }
    const [row] = await db
      .select()
      .from(configs)
      .where(and(...conds))
      .limit(1);
    return row ? toConfigDoc(row) : null;
  }

  async function listAllConfigs(
    filter?: { isActive?: boolean },
    db: DbClient = getDb(),
  ): Promise<IConfig[]> {
    const rows = await db
      .select()
      .from(configs)
      .where(filter?.isActive !== undefined ? eq(configs.isActive, filter.isActive) : undefined)
      .orderBy(asc(configs.priority));
    return rows.map(toConfigDoc);
  }

  async function getApplicableConfigs(
    principals?: Array<{ principalType: string; principalId?: string | Types.ObjectId }>,
    db: DbClient = getDb(),
  ): Promise<IConfig[]> {
    const principalConds: SQL[] = [
      and(
        eq(configs.principalType, PrincipalType.ROLE),
        eq(configs.principalId, BASE_CONFIG_PRINCIPAL_ID),
      ) as SQL,
    ];

    if (principals?.length) {
      for (const p of principals) {
        if (p.principalId !== undefined) {
          principalConds.push(
            and(
              eq(configs.principalType, p.principalType),
              eq(configs.principalId, String(p.principalId)),
            ) as SQL,
          );
        }
      }
    }

    const rows = await db
      .select()
      .from(configs)
      .where(
        and(
          principalConds.length === 1 ? principalConds[0] : (or(...principalConds) as SQL),
          eq(configs.isActive, true),
        ),
      )
      .orderBy(asc(configs.priority));
    return rows.map(toConfigDoc);
  }

  /**
   * Upsert a principal's config overrides. `ON CONFLICT (principal_type, principal_id, tenant_id)
   * DO UPDATE` (p2-schema §3) replaces the Mongo dup-key retry. `expectEmpty` guards the update to
   * an untouched doc (empty overrides + no tombstones); a conflict against a non-empty doc leaves
   * it intact and returns `null`. `preservePriority` sets `priority` only on insert.
   */
  async function upsertConfig(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    overrides: Partial<TCustomConfig>,
    priority: number,
    db: DbClient = getDb(),
    options?: { expectEmpty?: boolean; preservePriority?: boolean },
  ): Promise<IConfig | null> {
    const [row] = await db
      .insert(configs)
      .values({
        principalType,
        principalId: String(principalId),
        principalModel,
        overrides,
        priority,
        isActive: true,
        configVersion: 1,
        tenantId: getInsertTenantId(),
      })
      .onConflictDoUpdate({
        target: [configs.principalType, configs.principalId, configs.tenantId],
        set: {
          principalModel: sql`excluded.principal_model`,
          overrides: sql`excluded.overrides`,
          isActive: true,
          configVersion: sql`${configs.configVersion} + 1`,
          ...(options?.preservePriority ? {} : { priority: sql`excluded.priority` }),
        },
        setWhere: options?.expectEmpty ? emptyDocCondition() : undefined,
      })
      .returning();
    return row ? toConfigDoc(row) : null;
  }

  /**
   * Atomically set specific `overrides.<path>` leaves and clear any tombstones that would suppress
   * them (the patched path and its ancestors). Upserts the config if it does not yet exist.
   */
  async function patchConfigFields(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fields: Record<string, unknown>,
    priority: number,
    db: DbClient = getDb(),
  ): Promise<IConfig | null> {
    const tombstonesToClear = [...new Set(Object.keys(fields).flatMap(getTombstonePathsToClear))];

    const [row] = await db
      .insert(configs)
      .values({
        principalType,
        principalId: String(principalId),
        principalModel,
        priority,
        overrides: buildOverridesExpression(sql`'{}'::jsonb`, fields),
        configVersion: 1,
        tenantId: getInsertTenantId(),
      })
      .onConflictDoUpdate({
        target: [configs.principalType, configs.principalId, configs.tenantId],
        set: {
          principalModel: sql`excluded.principal_model`,
          priority: sql`excluded.priority`,
          overrides: buildOverridesExpression(sql`${configs.overrides}`, fields),
          configVersion: sql`${configs.configVersion} + 1`,
          ...(tombstonesToClear.length > 0
            ? {
                tombstones: sql`COALESCE((SELECT array_agg(t) FROM unnest(${configs.tombstones}) AS t WHERE t <> ALL(${textArrayLiteral(tombstonesToClear)}::text[])), '{}'::text[])`,
              }
            : {}),
        },
      })
      .returning();
    return row ? toConfigDoc(row) : null;
  }

  /**
   * Remove an `overrides.<fieldPath>` subtree and record a tombstone that suppresses the inherited
   * value during resolution. Upserts the config if it does not yet exist.
   */
  async function tombstoneConfigField(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fieldPath: string,
    priority: number,
    db: DbClient = getDb(),
  ): Promise<IConfig | null> {
    const [row] = await db
      .insert(configs)
      .values({
        principalType,
        principalId: String(principalId),
        principalModel,
        priority,
        overrides: {},
        tombstones: [fieldPath],
        configVersion: 1,
        tenantId: getInsertTenantId(),
      })
      .onConflictDoUpdate({
        target: [configs.principalType, configs.principalId, configs.tenantId],
        set: {
          principalModel: sql`excluded.principal_model`,
          priority: sql`excluded.priority`,
          overrides: sql`${configs.overrides} #- ${pathLiteral(fieldPath)}::text[]`,
          tombstones: sql`CASE WHEN ${fieldPath} = ANY(${configs.tombstones}) THEN ${configs.tombstones} ELSE array_append(${configs.tombstones}, ${fieldPath}) END`,
          configVersion: sql`${configs.configVersion} + 1`,
        },
      })
      .returning();
    return row ? toConfigDoc(row) : null;
  }

  /**
   * Clear an `overrides.<fieldPath>` subtree and drop any tombstone at that path or below it, so a
   * later resolution re-inherits the value. Does not create the config (no upsert).
   */
  async function unsetConfigField(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    fieldPath: string,
    db: DbClient = getDb(),
  ): Promise<IConfig | null> {
    const [row] = await db
      .update(configs)
      .set({
        overrides: sql`${configs.overrides} #- ${pathLiteral(fieldPath)}::text[]`,
        tombstones: sql`COALESCE((SELECT array_agg(t) FROM unnest(${configs.tombstones}) AS t WHERE t !~ ${pathAndDescendantsRegexSource(fieldPath)}), '{}'::text[])`,
        configVersion: sql`${configs.configVersion} + 1`,
      })
      .where(principalCondition(principalType, String(principalId)))
      .returning();
    return row ? toConfigDoc(row) : null;
  }

  async function deleteConfig(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    db: DbClient = getDb(),
    options?: { expectEmpty?: boolean },
  ): Promise<IConfig | null> {
    const conds = [principalCondition(principalType, String(principalId))];
    if (options?.expectEmpty) {
      conds.push(emptyDocCondition());
    }
    const [row] = await db
      .delete(configs)
      .where(and(...conds))
      .returning();
    return row ? toConfigDoc(row) : null;
  }

  async function toggleConfigActive(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    isActive: boolean,
    db: DbClient = getDb(),
    options?: { expectEmpty?: boolean },
  ): Promise<IConfig | null> {
    const conds = [principalCondition(principalType, String(principalId))];
    if (options?.expectEmpty) {
      conds.push(emptyDocCondition());
    }
    const [row] = await db
      .update(configs)
      .set({ isActive })
      .where(and(...conds))
      .returning();
    return row ? toConfigDoc(row) : null;
  }

  return {
    listAllConfigs,
    findConfigByPrincipal,
    getApplicableConfigs,
    upsertConfig,
    patchConfigFields,
    tombstoneConfigField,
    unsetConfigField,
    deleteConfig,
    toggleConfigActive,
  };
}

export type ConfigMethods = ReturnType<typeof createConfigMethods>;
