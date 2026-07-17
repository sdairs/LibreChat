import { and, asc, count, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { AUTH_USER_DOC_BY_ID_PREFIX, CacheKeys } from 'librechat-data-provider';

import type { AnyPgColumn, PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type * as mongoose from 'mongoose';
import type { TUserFavorite } from 'librechat-data-provider';
import type {
  IUser,
  BalanceConfig,
  CreateUserRequest,
  UserDeleteResult,
  CacheStore,
} from '~/types';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { balances, publicUsersColumns, users } from '~/db/schema';
import { signPayload } from '~/crypto';

/** Default JWT session expiry: 15 minutes in milliseconds */
export const DEFAULT_SESSION_EXPIRY: number = 1000 * 60 * 15;

/** Unverified-user TTL offset in milliseconds (TTL #10, p2-schema §1.6): 7 days. */
const UNVERIFIED_USER_TTL_MS = 604800 * 1000;

interface UserMethodDeps {
  getCache?: (key: string) => CacheStore | undefined;
}

function isAuthUserDocCacheEnabled(): boolean {
  return process.env.AUTH_USER_CACHE_MODE === 'on';
}

/** Full `users` row shape (all columns, including the hidden ones). */
type UserRow = typeof users.$inferSelect;

/**
 * Lean `users` document with Mongo-parity field names. `_id` is a uuid string (api code calls
 * `._id.toString()`, which is a no-op on strings). Fields are optional/nullable so an object built
 * here is a legal single-cast to {@link IUser}: `IUser` is assignable to this shape (it only widens
 * the members), so `doc as IUser` needs no `unknown` bridge. `null`s are dropped by `stripNulls`.
 */
interface UserDoc {
  _id?: mongoose.Types.ObjectId | string;
  name?: string | null;
  username?: string | null;
  email?: string | null;
  emailVerified?: boolean;
  password?: string | null;
  avatar?: string | null;
  provider?: string | null;
  role?: string | null;
  googleId?: string | null;
  facebookId?: string | null;
  openidId?: string | null;
  openidIssuer?: string | null;
  samlId?: string | null;
  ldapId?: string | null;
  githubId?: string | null;
  discordId?: string | null;
  appleId?: string | null;
  plugins?: string[] | null;
  twoFactorEnabled?: boolean;
  totpSecret?: string | null;
  backupCodes?: IUser['backupCodes'] | null;
  pendingTotpSecret?: string | null;
  pendingBackupCodes?: IUser['pendingBackupCodes'] | null;
  refreshToken?: IUser['refreshToken'] | null;
  expiresAt?: Date | null;
  termsAccepted?: boolean;
  termsAcceptedAt?: Date | null;
  personalization?: IUser['personalization'] | null;
  favorites?: TUserFavorite[] | null;
  skillStates?: Record<string, boolean> | null;
  idOnTheSource?: string | null;
  tenantId?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Hidden (`select: false`) doc fields — never returned unless explicitly opted into. */
const HIDDEN_FIELDS = [
  'password',
  'totpSecret',
  'backupCodes',
  'pendingTotpSecret',
  'pendingBackupCodes',
] as const;

/**
 * Non-sensitive columns plus the hidden ones, used when a read opts into a hidden field. Default
 * reads use {@link publicUsersColumns} so password/2FA secrets never leave the database.
 */
const fullUserColumns = {
  ...publicUsersColumns,
  password: users.password,
  totpSecret: users.totpSecret,
  backupCodes: users.backupCodes,
  pendingTotpSecret: users.pendingTotpSecret,
  pendingBackupCodes: users.pendingBackupCodes,
} as const;

/** Mongo filter-field name → column, for the small set of `findUser*`/`countUsers` predicates. */
const USER_FILTER_COLUMNS: Record<string, AnyPgColumn> = {
  _id: users.id,
  name: users.name,
  username: users.username,
  email: users.email,
  emailVerified: users.emailVerified,
  provider: users.provider,
  role: users.role,
  twoFactorEnabled: users.twoFactorEnabled,
  googleId: users.googleId,
  facebookId: users.facebookId,
  openidId: users.openidId,
  openidIssuer: users.openidIssuer,
  samlId: users.samlId,
  ldapId: users.ldapId,
  githubId: users.githubId,
  discordId: users.discordId,
  appleId: users.appleId,
  idOnTheSource: users.idOnTheSource,
  tenantId: users.tenantId,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
};

function columnForField(field: string): AnyPgColumn {
  const column = USER_FILTER_COLUMNS[field];
  if (!column) {
    throw new Error(`Unsupported user filter field: ${field}`);
  }
  return column;
}

/**
 * Translates a single filter field into SQL. Email values are lowercased+trimmed (Mongo
 * `lowercase: true` parity); a `RegExp` becomes a POSIX regex match; `{ $in: [...] }` becomes
 * an `IN (...)`; everything else is an equality.
 */
function fieldCondition(field: string, value: unknown): SQL {
  const column = columnForField(field);
  if (value === null) {
    return sql`${column} IS NULL`;
  }
  if (value instanceof RegExp) {
    return value.flags.includes('i')
      ? sql`${column} ~* ${value.source}`
      : sql`${column} ~ ${value.source}`;
  }
  if (typeof value === 'object') {
    const inList = (value as { $in?: unknown }).$in;
    if (Array.isArray(inList)) {
      return inArray(column, inList as (string | number)[]);
    }
    throw new Error(`Unsupported user filter operator for field "${field}"`);
  }
  const scalar =
    field === 'email' && typeof value === 'string' ? value.trim().toLowerCase() : value;
  return sql`${column} = ${scalar}`;
}

/** Builds a `WHERE` predicate from a Mongo-style filter (supports scalar, `$in`, `$or`, `$and`). */
function buildWhere(criteria: mongoose.FilterQuery<IUser>): SQL | undefined {
  const conds: SQL[] = [];
  const entries = Object.entries(criteria) as Array<[string, unknown]>;
  for (const [key, value] of entries) {
    if (key === '$or' && Array.isArray(value)) {
      const sub = or(...value.map((c) => buildWhere(c)).filter((c): c is SQL => c != null));
      if (sub) {
        conds.push(sub);
      }
      continue;
    }
    if (key === '$and' && Array.isArray(value)) {
      const sub = and(...value.map((c) => buildWhere(c)).filter((c): c is SQL => c != null));
      if (sub) {
        conds.push(sub);
      }
      continue;
    }
    conds.push(fieldCondition(key, value));
  }
  if (conds.length === 0) {
    return undefined;
  }
  return conds.length === 1 ? conds[0] : and(...conds);
}

/** Maps a Mongo `{ field: 1 | -1 }` sort into drizzle `ORDER BY` terms. */
function sortToOrderBy(sort: Record<string, 1 | -1>): SQL[] {
  const terms: SQL[] = [];
  for (const [field, direction] of Object.entries(sort)) {
    const column = columnForField(field);
    terms.push(direction === 1 ? asc(column) : desc(column));
  }
  return terms;
}

/** Maps a PG `users` row to a lean, Mongo-parity document (renames `id`→`_id`, drops `null`s). */
function toUserDoc(row: Partial<UserRow>): UserDoc {
  const doc: UserDoc = {
    _id: row.id,
    name: row.name,
    username: row.username,
    email: row.email,
    emailVerified: row.emailVerified,
    avatar: row.avatar,
    provider: row.provider,
    role: row.role,
    googleId: row.googleId,
    facebookId: row.facebookId,
    openidId: row.openidId,
    openidIssuer: row.openidIssuer,
    samlId: row.samlId,
    ldapId: row.ldapId,
    githubId: row.githubId,
    discordId: row.discordId,
    appleId: row.appleId,
    plugins: row.plugins as string[] | null,
    twoFactorEnabled: row.twoFactorEnabled,
    refreshToken: row.refreshToken as IUser['refreshToken'] | null,
    expiresAt: row.expiresAt,
    termsAccepted: row.termsAccepted,
    termsAcceptedAt: row.termsAcceptedAt,
    personalization: row.personalization as IUser['personalization'] | null,
    favorites: row.favorites as TUserFavorite[] | null,
    skillStates: row.skillStates as Record<string, boolean> | null,
    idOnTheSource: row.idOnTheSource,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.password !== undefined) {
    doc.password = row.password;
  }
  if (row.totpSecret !== undefined) {
    doc.totpSecret = row.totpSecret;
  }
  if (row.backupCodes !== undefined) {
    doc.backupCodes = row.backupCodes as IUser['backupCodes'] | null;
  }
  if (row.pendingTotpSecret !== undefined) {
    doc.pendingTotpSecret = row.pendingTotpSecret;
  }
  if (row.pendingBackupCodes !== undefined) {
    doc.pendingBackupCodes = row.pendingBackupCodes as IUser['pendingBackupCodes'] | null;
  }
  return stripNulls(doc);
}

/** Splits a field-selection spec into raw tokens (array as-is, string on whitespace, null → none). */
function normalizeSpecTokens(spec?: string | string[] | null): string[] {
  if (spec == null) {
    return [];
  }
  if (Array.isArray(spec)) {
    return spec;
  }
  return spec.split(/\s+/);
}

interface ParsedProjection {
  plain: Set<string>;
  plus: Set<string>;
  minus: Set<string>;
  optedHidden: Set<string>;
  wantsHidden: boolean;
}

/**
 * Parses a Mongo field-selection spec (space-separated string or array) into inclusion/exclusion
 * token sets. `+field` opts a hidden field in; `__v` (dropped in PG) is ignored.
 */
function parseProjection(spec?: string | string[] | null): ParsedProjection {
  const plain = new Set<string>();
  const plus = new Set<string>();
  const minus = new Set<string>();
  const optedHidden = new Set<string>();
  const tokens = normalizeSpecTokens(spec);
  for (const token of tokens) {
    if (!token || token === '__v' || token === '+__v' || token === '-__v') {
      continue;
    }
    if (token.startsWith('+')) {
      plus.add(token.slice(1));
    } else if (token.startsWith('-')) {
      minus.add(token.slice(1));
    } else {
      plain.add(token);
    }
  }
  for (const field of HIDDEN_FIELDS) {
    if (plain.has(field) || plus.has(field)) {
      optedHidden.add(field);
    }
  }
  return { plain, plus, minus, optedHidden, wantsHidden: optedHidden.size > 0 };
}

/**
 * Applies the parsed field selection to an already-mapped doc: drops non-opted-in hidden fields,
 * then either keeps only the inclusion set (Mongo always keeps `_id`) or removes the exclusion set.
 */
function applyProjection(doc: UserDoc, parsed: ParsedProjection): void {
  for (const field of HIDDEN_FIELDS) {
    if (!parsed.optedHidden.has(field)) {
      delete doc[field as keyof UserDoc];
    }
  }
  if (parsed.plain.size > 0) {
    const keep = new Set<string>(['_id', ...parsed.plain, ...parsed.plus]);
    for (const field of parsed.minus) {
      keep.delete(field);
    }
    for (const key of Object.keys(doc)) {
      if (!keep.has(key)) {
        delete doc[key as keyof UserDoc];
      }
    }
    return;
  }
  for (const field of parsed.minus) {
    delete doc[field as keyof UserDoc];
  }
}

/** Runs a `users` select with the right column set (hidden columns only when opted in). */
async function selectUsers(
  cond: SQL | undefined,
  wantsHidden: boolean,
  orderBy: SQL[],
  limit?: number,
  offset?: number,
): Promise<Array<Partial<UserRow>>> {
  const columns = wantsHidden ? fullUserColumns : publicUsersColumns;
  let query = getDb().select(columns).from(users).$dynamic();
  if (cond) {
    query = query.where(cond);
  }
  if (orderBy.length > 0) {
    query = query.orderBy(...orderBy);
  }
  if (offset != null) {
    query = query.offset(offset);
  }
  if (limit != null && limit > 0) {
    query = query.limit(limit);
  }
  return query;
}

/** Escapes LIKE/ILIKE wildcards so a search pattern is matched literally (backslash escape). */
function escapeLike(pattern: string): string {
  return pattern.replace(/[\\%_]/g, '\\$&');
}

/** Copies writable `IUser` fields onto a column payload, normalizing email/username casing. */
function toColumnValues(data: Partial<IUser>): Partial<typeof users.$inferInsert> {
  const values: Partial<typeof users.$inferInsert> = {};
  if (data.name !== undefined) {
    values.name = data.name;
  }
  if (data.username !== undefined) {
    values.username = data.username.toLowerCase();
  }
  if (data.email !== undefined) {
    values.email = data.email.trim().toLowerCase();
  }
  if (data.emailVerified !== undefined) {
    values.emailVerified = data.emailVerified;
  }
  if (data.password !== undefined) {
    values.password = data.password;
  }
  if (data.avatar !== undefined) {
    values.avatar = data.avatar;
  }
  if (data.provider !== undefined) {
    values.provider = data.provider;
  }
  if (data.role !== undefined) {
    values.role = data.role;
  }
  if (data.googleId !== undefined) {
    values.googleId = data.googleId;
  }
  if (data.facebookId !== undefined) {
    values.facebookId = data.facebookId;
  }
  if (data.openidId !== undefined) {
    values.openidId = data.openidId;
  }
  if (data.openidIssuer !== undefined) {
    values.openidIssuer = data.openidIssuer;
  }
  if (data.samlId !== undefined) {
    values.samlId = data.samlId;
  }
  if (data.ldapId !== undefined) {
    values.ldapId = data.ldapId;
  }
  if (data.githubId !== undefined) {
    values.githubId = data.githubId;
  }
  if (data.discordId !== undefined) {
    values.discordId = data.discordId;
  }
  if (data.appleId !== undefined) {
    values.appleId = data.appleId;
  }
  if (data.plugins !== undefined) {
    values.plugins = data.plugins;
  }
  if (data.twoFactorEnabled !== undefined) {
    values.twoFactorEnabled = data.twoFactorEnabled;
  }
  if (data.totpSecret !== undefined) {
    values.totpSecret = data.totpSecret;
  }
  if (data.backupCodes !== undefined) {
    values.backupCodes = data.backupCodes;
  }
  if (data.pendingTotpSecret !== undefined) {
    values.pendingTotpSecret = data.pendingTotpSecret;
  }
  if (data.pendingBackupCodes !== undefined) {
    values.pendingBackupCodes = data.pendingBackupCodes;
  }
  if (data.refreshToken !== undefined) {
    values.refreshToken = data.refreshToken;
  }
  if (data.termsAccepted !== undefined) {
    values.termsAccepted = data.termsAccepted;
  }
  if (data.termsAcceptedAt !== undefined) {
    values.termsAcceptedAt = data.termsAcceptedAt;
  }
  if (data.personalization !== undefined) {
    values.personalization = data.personalization;
  }
  if (data.favorites !== undefined) {
    values.favorites = data.favorites;
  }
  if (data.skillStates !== undefined) {
    values.skillStates = data.skillStates;
  }
  if (data.idOnTheSource !== undefined) {
    values.idOnTheSource = data.idOnTheSource;
  }
  return values;
}

/** Factory function that takes mongoose instance and returns the methods */
export function createUserMethods(
  _mongoose: typeof import('mongoose'),
  deps: UserMethodDeps = {},
): {
  findUser: (
    searchCriteria: mongoose.FilterQuery<IUser>,
    fieldsToSelect?: string | string[] | null,
  ) => Promise<IUser | null>;
  findUsers: (
    searchCriteria: mongoose.FilterQuery<IUser>,
    fieldsToSelect?: string | string[] | null,
    options?: { limit?: number; offset?: number; sort?: Record<string, 1 | -1> },
  ) => Promise<IUser[]>;
  countUsers: (filter?: mongoose.FilterQuery<IUser>) => Promise<number>;
  createUser: (
    data: CreateUserRequest,
    balanceConfig?: BalanceConfig,
    disableTTL?: boolean,
    returnUser?: boolean,
  ) => Promise<string | Partial<IUser>>;
  updateUser: (userId: string, updateData: Partial<IUser>) => Promise<IUser | null>;
  acceptTerms: (userId: string) => Promise<IUser | null>;
  searchUsers: ({
    searchPattern,
    limit,
    fieldsToSelect,
  }: {
    searchPattern: string;
    limit?: number;
    fieldsToSelect?: string | string[] | null;
  }) => Promise<
    {
      _id: mongoose.Types.ObjectId;
      id: string;
      name?: string;
      username?: string;
      email: string;
      emailVerified: boolean;
      password?: string;
      avatar?: string;
      provider: string;
      role?: string;
      googleId?: string;
      facebookId?: string;
      openidId?: string;
      samlId?: string;
      ldapId?: string;
      githubId?: string;
      discordId?: string;
      appleId?: string;
      plugins?: string[];
      openidIssuer?: string;
      twoFactorEnabled?: boolean;
      totpSecret?: string;
      backupCodes?: Array<{
        codeHash: string;
        used: boolean;
        usedAt?: Date | null;
      }>;
      pendingTotpSecret?: string;
      pendingBackupCodes?: Array<{
        codeHash: string;
        used: boolean;
        usedAt?: Date | null;
      }>;
      refreshToken?: Array<{
        refreshToken: string;
      }>;
      expiresAt?: Date;
      termsAccepted?: boolean;
      personalization?: {
        memories?: boolean;
      };
      favorites?: import('librechat-data-provider').TUserFavorite[];
      skillStates?: Record<string, boolean>;
      createdAt?: Date;
      updatedAt?: Date;
      idOnTheSource?: string;
      tenantId?: string;
      federatedTokens?: import('~/types').OIDCTokens;
      openidTokens?: import('~/types').OIDCTokens;
      $locals: Record<string, unknown>;
      $op: 'save' | 'validate' | 'remove' | null;
      $where: Record<string, unknown>;
      baseModelName?: string;
      collection: mongoose.Collection;
      db: mongoose.Connection;
      errors?: mongoose.Error.ValidationError;
      isNew: boolean;
      schema: mongoose.Schema;
    }[]
  >;
  getUserById: (userId: string, fieldsToSelect?: string | string[] | null) => Promise<IUser | null>;
  generateToken: (user: IUser, expiresIn?: number) => Promise<string>;
  deleteUserById: (userId: string) => Promise<UserDeleteResult>;
  updateUserPlugins: (
    userId: string,
    plugins: string[] | undefined,
    pluginKey: string,
    action: 'install' | 'uninstall',
  ) => Promise<IUser | null>;
  toggleUserMemories: (userId: string, memoriesEnabled: boolean) => Promise<IUser | null>;
} {
  /**
   * Search for a single user based on partial data and return matching user document as plain object.
   * Email fields in searchCriteria are automatically normalized to lowercase for case-insensitive matching.
   */
  async function findUser(
    searchCriteria: mongoose.FilterQuery<IUser>,
    fieldsToSelect?: string | string[] | null,
  ): Promise<IUser | null> {
    const parsed = parseProjection(fieldsToSelect);
    const rows = await selectUsers(buildWhere(searchCriteria), parsed.wantsHidden, [], 1);
    if (rows.length === 0) {
      return null;
    }
    const doc = toUserDoc(rows[0]);
    applyProjection(doc, parsed);
    return doc as IUser;
  }

  async function findUsers(
    searchCriteria: mongoose.FilterQuery<IUser>,
    fieldsToSelect?: string | string[] | null,
    options?: { limit?: number; offset?: number; sort?: Record<string, 1 | -1> },
  ): Promise<IUser[]> {
    const parsed = parseProjection(fieldsToSelect);
    const orderBy = options?.sort != null ? sortToOrderBy(options.sort) : [];
    const rows = await selectUsers(
      buildWhere(searchCriteria),
      parsed.wantsHidden,
      orderBy,
      options?.limit,
      options?.offset,
    );
    return rows.map((row) => {
      const doc = toUserDoc(row);
      applyProjection(doc, parsed);
      return doc as IUser;
    });
  }

  /**
   * Count the number of user documents in the collection based on the provided filter.
   */
  async function countUsers(filter: mongoose.FilterQuery<IUser> = {}): Promise<number> {
    const cond = buildWhere(filter);
    let query = getDb().select({ value: count() }).from(users).$dynamic();
    if (cond) {
      query = query.where(cond);
    }
    const rows = await query;
    return rows[0]?.value ?? 0;
  }

  /**
   * Creates a new user, optionally with a TTL of 1 week.
   */
  async function createUser(
    data: CreateUserRequest,
    balanceConfig?: BalanceConfig,
    disableTTL: boolean = true,
    returnUser: boolean = false,
  ): Promise<string | Partial<IUser>> {
    const id = newId();
    const values: typeof users.$inferInsert = {
      ...toColumnValues(data),
      id,
      email: data.email.trim().toLowerCase(),
      tenantId: getInsertTenantId(),
    };
    if (!disableTTL) {
      values.expiresAt = new Date(Date.now() + UNVERIFIED_USER_TTL_MS);
    }

    const db = getDb();
    await db.insert(users).values(values);

    /** If balance is enabled, create or update a balance record for the user */
    if (balanceConfig?.enabled && balanceConfig?.startBalance) {
      const insertValues: typeof balances.$inferInsert = {
        id: newId(),
        userId: id,
        tokenCredits: balanceConfig.startBalance,
        tenantId: getInsertTenantId(),
      };
      const updateSet: PgUpdateSetSource<typeof balances> = {
        tokenCredits: sql`${balances.tokenCredits} + ${balanceConfig.startBalance}`,
      };
      if (
        balanceConfig.autoRefillEnabled &&
        balanceConfig.refillIntervalValue != null &&
        balanceConfig.refillIntervalUnit != null &&
        balanceConfig.refillAmount != null
      ) {
        insertValues.autoRefillEnabled = true;
        insertValues.refillIntervalValue = balanceConfig.refillIntervalValue;
        insertValues.refillIntervalUnit = balanceConfig.refillIntervalUnit;
        insertValues.refillAmount = balanceConfig.refillAmount;
        updateSet.autoRefillEnabled = true;
        updateSet.refillIntervalValue = balanceConfig.refillIntervalValue;
        updateSet.refillIntervalUnit = balanceConfig.refillIntervalUnit;
        updateSet.refillAmount = balanceConfig.refillAmount;
      }
      await db
        .insert(balances)
        .values(insertValues)
        .onConflictDoUpdate({ target: [balances.userId, balances.tenantId], set: updateSet });
    }

    if (returnUser) {
      const rows = await db.select(publicUsersColumns).from(users).where(eq(users.id, id)).limit(1);
      return toUserDoc(rows[0]) as IUser;
    }
    return id;
  }

  /**
   * Update a user with new data without overwriting existing properties.
   */
  async function updateUser(userId: string, updateData: Partial<IUser>): Promise<IUser | null> {
    const values = toColumnValues(updateData);
    /** Clear expiresAt to prevent unverified-user TTL sweeps (Mongo `$unset: { expiresAt }`). */
    values.expiresAt = null;
    const rows = await getDb()
      .update(users)
      .set(values)
      .where(eq(users.id, userId))
      .returning(publicUsersColumns);
    await invalidateAuthUserDocCache(userId);
    if (rows.length === 0) {
      return null;
    }
    return toUserDoc(rows[0]) as IUser;
  }

  async function invalidateAuthUserDocCache(userId: string): Promise<void> {
    if (!isAuthUserDocCacheEnabled()) {
      return;
    }
    const cache = deps.getCache?.(CacheKeys.AUTH_USER_DOC);
    if (!cache?.get || !cache?.delete) {
      return;
    }
    try {
      const indexKey = `${AUTH_USER_DOC_BY_ID_PREFIX}:${userId}`;
      const cachedKeys = await cache.get(indexKey);
      if (Array.isArray(cachedKeys)) {
        await Promise.all(
          cachedKeys.map((key) => (typeof key === 'string' ? cache.delete?.(key) : undefined)),
        );
      }
      await cache.delete(indexKey);
    } catch {
      // Cache invalidation must not make a user update fail.
    }
  }

  /**
   * Atomically records terms acceptance for a user.
   * Sets termsAccepted and, only when no timestamp is already stored, stamps
   * termsAcceptedAt with the server time so the first acceptance within a terms
   * cycle is preserved across concurrent or repeated requests.
   */
  async function acceptTerms(userId: string): Promise<IUser | null> {
    const rows = await getDb()
      .update(users)
      .set({
        termsAccepted: true,
        termsAcceptedAt: sql`coalesce(${users.termsAcceptedAt}, now())`,
      })
      .where(eq(users.id, userId))
      .returning(publicUsersColumns);
    if (rows.length === 0) {
      return null;
    }
    await invalidateAuthUserDocCache(userId);
    return toUserDoc(rows[0]) as IUser;
  }

  /**
   * Retrieve a user by ID and convert the found user document to a plain object.
   */
  async function getUserById(
    userId: string,
    fieldsToSelect?: string | string[] | null,
  ): Promise<IUser | null> {
    const parsed = parseProjection(fieldsToSelect);
    const rows = await selectUsers(eq(users.id, userId), parsed.wantsHidden, [], 1);
    if (rows.length === 0) {
      return null;
    }
    const doc = toUserDoc(rows[0]);
    applyProjection(doc, parsed);
    return doc as IUser;
  }

  /**
   * Delete a user by their unique ID.
   */
  async function deleteUserById(userId: string): Promise<UserDeleteResult> {
    try {
      const rows = await getDb().delete(users).where(eq(users.id, userId)).returning({
        id: users.id,
      });
      if (rows.length === 0) {
        return { deletedCount: 0, message: 'No user found with that ID.' };
      }
      await invalidateAuthUserDocCache(userId);
      return { deletedCount: rows.length, message: 'User was deleted successfully.' };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      throw new Error('Error deleting user: ' + errorMessage);
    }
  }

  /**
   * Generates a JWT token for a given user.
   * @param user - The user object
   * @param expiresIn - Optional expiry time in milliseconds. Default: 15 minutes
   */
  async function generateToken(user: IUser, expiresIn?: number): Promise<string> {
    if (!user) {
      throw new Error('No user provided');
    }

    const expires = expiresIn ?? DEFAULT_SESSION_EXPIRY;

    return await signPayload({
      payload: {
        id: user._id,
        username: user.username,
        provider: user.provider,
        email: user.email,
      },
      secret: process.env.JWT_SECRET,
      expirationTime: expires / 1000,
    });
  }

  /**
   * Update a user's personalization memories setting.
   * Handles the edge case where the personalization object doesn't exist.
   */
  async function toggleUserMemories(
    userId: string,
    memoriesEnabled: boolean,
  ): Promise<IUser | null> {
    const rows = await getDb()
      .update(users)
      .set({
        personalization: sql`jsonb_set(coalesce(${users.personalization}, '{}'::jsonb), '{memories}', to_jsonb(${memoriesEnabled}::boolean))`,
      })
      .where(eq(users.id, userId))
      .returning(publicUsersColumns);
    if (rows.length === 0) {
      return null;
    }
    await invalidateAuthUserDocCache(userId);
    return toUserDoc(rows[0]) as IUser;
  }

  /**
   * Search for users by pattern matching on name, email, or username (case-insensitive)
   * @param searchPattern - The pattern to search for
   * @param limit - Maximum number of results to return
   * @param fieldsToSelect - The fields to include or exclude in the returned documents
   * @returns Array of matching user documents
   */
  const searchUsers = async function ({
    searchPattern,
    limit = 20,
    fieldsToSelect = null,
  }: {
    searchPattern: string;
    limit?: number;
    fieldsToSelect?: string | string[] | null;
  }): Promise<IUser[]> {
    if (!searchPattern || searchPattern.trim().length === 0) {
      return [];
    }

    const trimmedPattern = searchPattern.trim();
    const like = `%${escapeLike(trimmedPattern)}%`;
    const parsed = parseProjection(fieldsToSelect);
    const cond = or(
      sql`${users.email} ILIKE ${like}`,
      sql`${users.name} ILIKE ${like}`,
      sql`${users.username} ILIKE ${like}`,
    );
    /** Fetch more results than needed to allow for relevance sorting. */
    const rows = await selectUsers(cond, parsed.wantsHidden, [], limit * 2);
    const docs = rows.map((row) => toUserDoc(row));

    /** Score results by relevance */
    const startsWithPattern = trimmedPattern.toLowerCase();

    const scoredUsers = docs.map((user) => {
      const searchableFields = [user.name, user.email, user.username].filter(
        (field): field is string => typeof field === 'string' && field.length > 0,
      );
      let maxScore = 0;

      for (const field of searchableFields) {
        const fieldLower = field.toLowerCase();
        let score = 0;

        // Exact match gets highest score
        if (fieldLower === startsWithPattern) {
          score = 100;
        }
        // Starts with query gets high score
        else if (fieldLower.startsWith(startsWithPattern)) {
          score = 80;
        }
        // Contains query gets medium score
        else if (fieldLower.includes(startsWithPattern)) {
          score = 50;
        }
        // Default score for database match
        else {
          score = 10;
        }

        maxScore = Math.max(maxScore, score);
      }

      return { user, score: maxScore };
    });

    /** Top results sorted by relevance */
    return scoredUsers
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ user }) => {
        applyProjection(user, parsed);
        return user as IUser;
      });
  };

  /**
   * Updates the plugins for a user based on the action specified (install/uninstall).
   * @param userId - The user ID whose plugins are to be updated
   * @param plugins - The current plugins array
   * @param pluginKey - The key of the plugin to install or uninstall
   * @param action - The action to perform, 'install' or 'uninstall'
   * @returns The result of the update operation or null if action is invalid
   */
  async function updateUserPlugins(
    userId: string,
    plugins: string[] | undefined,
    pluginKey: string,
    action: 'install' | 'uninstall',
  ): Promise<IUser | null> {
    const userPlugins = plugins ?? [];
    if (action === 'install') {
      return updateUser(userId, { plugins: [...userPlugins, pluginKey] });
    }
    if (action === 'uninstall') {
      return updateUser(userId, {
        plugins: userPlugins.filter((plugin) => plugin !== pluginKey),
      });
    }
    return null;
  }

  return {
    findUser,
    findUsers,
    countUsers,
    createUser,
    updateUser,
    acceptTerms,
    searchUsers,
    getUserById,
    generateToken,
    deleteUserById,
    updateUserPlugins,
    toggleUserMemories,
  };
}

export type UserMethods = ReturnType<typeof createUserMethods>;
