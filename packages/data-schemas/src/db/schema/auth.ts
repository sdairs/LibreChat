import { sql } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { pk, tenantIdColumn, tenantPolicy, timestamps, tstz } from './base';

/** Application users. OAuth provider ids and 2FA secrets live here; secrets are hidden columns. */
export const users = pgTable(
  'users',
  {
    id: pk(),
    name: text('name'),
    username: text('username').notNull().default(''),
    email: text('email').notNull(),
    emailVerified: boolean('email_verified').notNull().default(false),
    password: text('password'),
    avatar: text('avatar'),
    provider: text('provider').notNull().default('local'),
    role: text('role').notNull().default('USER'),
    googleId: text('google_id'),
    facebookId: text('facebook_id'),
    openidId: text('openid_id'),
    openidIssuer: text('openid_issuer'),
    samlId: text('saml_id'),
    ldapId: text('ldap_id'),
    githubId: text('github_id'),
    discordId: text('discord_id'),
    appleId: text('apple_id'),
    plugins: jsonb('plugins'),
    twoFactorEnabled: boolean('two_factor_enabled').notNull().default(false),
    totpSecret: text('totp_secret'),
    backupCodes: jsonb('backup_codes'),
    pendingTotpSecret: text('pending_totp_secret'),
    pendingBackupCodes: jsonb('pending_backup_codes'),
    refreshToken: jsonb('refresh_token'),
    expiresAt: tstz('expires_at'),
    termsAccepted: boolean('terms_accepted').notNull().default(false),
    termsAcceptedAt: tstz('terms_accepted_at'),
    personalization: jsonb('personalization')
      .notNull()
      .default(sql`'{}'::jsonb`),
    favorites: jsonb('favorites')
      .notNull()
      .default(sql`'[]'::jsonb`),
    skillStates: jsonb('skill_states')
      .notNull()
      .default(sql`'{}'::jsonb`),
    idOnTheSource: text('id_on_the_source'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('users_email_tenant_id_key').on(table.email, table.tenantId),
    index('users_role_tenant_id_idx').on(table.role, table.tenantId),
    index('users_id_on_the_source_openid_issuer_tenant_id_idx').on(
      table.idOnTheSource,
      table.openidIssuer,
      table.tenantId,
    ),
    uniqueIndex('users_google_id_tenant_id_key')
      .on(table.googleId, table.tenantId)
      .where(sql`google_id IS NOT NULL`),
    uniqueIndex('users_facebook_id_tenant_id_key')
      .on(table.facebookId, table.tenantId)
      .where(sql`facebook_id IS NOT NULL`),
    uniqueIndex('users_saml_id_tenant_id_key')
      .on(table.samlId, table.tenantId)
      .where(sql`saml_id IS NOT NULL`),
    uniqueIndex('users_ldap_id_tenant_id_key')
      .on(table.ldapId, table.tenantId)
      .where(sql`ldap_id IS NOT NULL`),
    uniqueIndex('users_github_id_tenant_id_key')
      .on(table.githubId, table.tenantId)
      .where(sql`github_id IS NOT NULL`),
    uniqueIndex('users_discord_id_tenant_id_key')
      .on(table.discordId, table.tenantId)
      .where(sql`discord_id IS NOT NULL`),
    uniqueIndex('users_apple_id_tenant_id_key')
      .on(table.appleId, table.tenantId)
      .where(sql`apple_id IS NOT NULL`),
    uniqueIndex('users_openid_id_openid_issuer_tenant_id_key')
      .on(table.openidId, table.openidIssuer, table.tenantId)
      .where(sql`openid_id IS NOT NULL`),
    index('users_expires_at_idx')
      .on(table.expiresAt)
      .where(sql`expires_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Non-sensitive `users` columns for default reads. Opt-in reads name the hidden columns
 * (password, totp_secret, backup_codes, pending_totp_secret, pending_backup_codes) explicitly.
 */
export const publicUsersColumns = {
  id: users.id,
  name: users.name,
  username: users.username,
  email: users.email,
  emailVerified: users.emailVerified,
  avatar: users.avatar,
  provider: users.provider,
  role: users.role,
  googleId: users.googleId,
  facebookId: users.facebookId,
  openidId: users.openidId,
  openidIssuer: users.openidIssuer,
  samlId: users.samlId,
  ldapId: users.ldapId,
  githubId: users.githubId,
  discordId: users.discordId,
  appleId: users.appleId,
  plugins: users.plugins,
  twoFactorEnabled: users.twoFactorEnabled,
  refreshToken: users.refreshToken,
  expiresAt: users.expiresAt,
  termsAccepted: users.termsAccepted,
  termsAcceptedAt: users.termsAcceptedAt,
  personalization: users.personalization,
  favorites: users.favorites,
  skillStates: users.skillStates,
  idOnTheSource: users.idOnTheSource,
  tenantId: users.tenantId,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
} as const;

/** Refresh-token sessions (not express-session). TTL #6 swept on `expiration`. */
export const sessions = pgTable(
  'sessions',
  {
    id: pk(),
    refreshTokenHash: text('refresh_token_hash').notNull(),
    expiration: tstz('expiration').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('sessions_user_id_idx').on(table.userId),
    index('sessions_refresh_token_hash_idx').on(table.refreshTokenHash),
    index('sessions_expiration_idx').on(table.expiration),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * MCP OAuth / password-reset / 2FA / invite tokens. TTL #8 swept on `expires_at`. `user_id` is
 * nullable: invite tokens are minted before the invited user exists (keyed by `email`), so it stays
 * NULL until the invite is consumed at registration.
 */
export const tokens = pgTable(
  'tokens',
  {
    id: pk(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    email: text('email'),
    type: text('type'),
    identifier: text('identifier'),
    token: text('token').notNull(),
    metadata: jsonb('metadata'),
    expiresAt: tstz('expires_at').notNull(),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('tokens_user_id_type_identifier_idx').on(table.userId, table.type, table.identifier),
    index('tokens_identifier_idx').on(table.identifier),
    index('tokens_email_idx').on(table.email),
    index('tokens_expires_at_idx').on(table.expiresAt),
    tenantPolicy(),
  ],
).enableRLS();

/** User-provided endpoint API keys (encrypted `value`). TTL #4 swept on `expires_at`. */
export const keys = pgTable(
  'keys',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    value: text('value').notNull(),
    expiresAt: tstz('expires_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('keys_user_id_name_tenant_id_key').on(table.userId, table.name, table.tenantId),
    index('keys_expires_at_idx')
      .on(table.expiresAt)
      .where(sql`expires_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Per-user personal access tokens (`lcp_` prefix). Account-scoped, session-equivalent credentials
 * minted by the CLI. `key_hash` is hidden; `user_id` FK CASCADE. TTL swept on `expires_at`
 * (nullable = non-expiring).
 */
export const personalAccessTokens = pgTable(
  'personal_access_tokens',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    keyHash: text('key_hash').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    lastUsedAt: tstz('last_used_at'),
    expiresAt: tstz('expires_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('personal_access_tokens_user_id_idx').on(table.userId),
    index('personal_access_tokens_key_hash_idx').on(table.keyHash),
    index('personal_access_tokens_expires_at_idx')
      .on(table.expiresAt)
      .where(sql`expires_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Non-sensitive `personal_access_tokens` columns for default reads. Opt-in reads name the hidden
 * `key_hash` column explicitly.
 */
export const publicPersonalAccessTokensColumns = {
  id: personalAccessTokens.id,
  userId: personalAccessTokens.userId,
  name: personalAccessTokens.name,
  keyPrefix: personalAccessTokens.keyPrefix,
  lastUsedAt: personalAccessTokens.lastUsedAt,
  expiresAt: personalAccessTokens.expiresAt,
  tenantId: personalAccessTokens.tenantId,
  createdAt: personalAccessTokens.createdAt,
  updatedAt: personalAccessTokens.updatedAt,
} as const;

/** Per-user token-credit balances. One row per user (upsert / ON CONFLICT target). */
export const balances = pgTable(
  'balances',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenCredits: doublePrecision('token_credits').notNull().default(0),
    autoRefillEnabled: boolean('auto_refill_enabled').notNull().default(false),
    refillIntervalValue: integer('refill_interval_value').notNull().default(30),
    refillIntervalUnit: text('refill_interval_unit').notNull().default('days'),
    lastRefill: tstz('last_refill').notNull().defaultNow(),
    refillAmount: doublePrecision('refill_amount').notNull().default(0),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('balances_user_id_tenant_id_key').on(table.userId, table.tenantId),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * PG session store for the OpenID/SAML express-session middleware (replaces memorystore).
 * String `sid` PK per the store contract, no uuid id. Pre-auth rows, so no FK. `tenant_id`
 * is present for uniformity but is always '' (the store is tenant-unaware).
 */
export const expressSessions = pgTable(
  'express_sessions',
  {
    sid: text('sid').primaryKey(),
    sess: jsonb('sess').notNull(),
    expire: tstz('expire').notNull(),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [index('express_sessions_expire_idx').on(table.expire), tenantPolicy()],
).enableRLS();
