import { and, asc, desc, eq, getTableColumns, ilike, inArray, or, sql } from 'drizzle-orm';
import {
  ResourceType,
  SKILL_NAME_MAX_LENGTH,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_DESCRIPTION_SHORT_THRESHOLD as SKILL_DESCRIPTION_SHORT_THRESHOLD_SHARED,
  SKILL_DISPLAY_TITLE_MAX_LENGTH,
  SKILL_BODY_MAX_LENGTH,
  SKILL_NAME_PATTERN as SKILL_NAME_PATTERN_SHARED,
} from 'librechat-data-provider';

import type { SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Types } from 'mongoose';
import type { CodeEnvRef } from 'librechat-data-provider';
import type { ISkill, ISkillFile, ISkillSummary } from '~/types/skill';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { agents, skillFiles, skills } from '~/db/schema';
import { stripYamlTrailingComment } from '~/utils/yaml';
import { isUuidString } from '~/utils/uuid';
import logger from '~/config/winston';

/** ---------- Validation helpers (pure) ---------- */

/**
 * A single validation issue emitted by a skill validator. Most issues are
 * errors and block the mutation; some are warnings (e.g. "description is
 * awfully short, Claude may undertrigger the skill") that surface inline
 * coaching without rejecting the request.
 */
export type ValidationIssue = {
  field: string;
  code: string;
  message: string;
  /**
   * Defaults to `'error'` when omitted. Errors cause `createSkill` /
   * `updateSkill` to throw with code `SKILL_VALIDATION_FAILED`; warnings
   * are surfaced on successful responses so the UI can show inline feedback.
   */
  severity?: 'error' | 'warning';
};

/** Partition an issue list into blocking errors and non-blocking warnings. */
export function partitionIssues(issues: ValidationIssue[]): {
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
} {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  for (const issue of issues) {
    if (issue.severity === 'warning') {
      warnings.push(issue);
    } else {
      errors.push(issue);
    }
  }
  return { errors, warnings };
}

const SKILL_NAME_MAX = SKILL_NAME_MAX_LENGTH;
const SKILL_DESCRIPTION_MAX = SKILL_DESCRIPTION_MAX_LENGTH;
const SKILL_DESCRIPTION_SHORT_THRESHOLD = SKILL_DESCRIPTION_SHORT_THRESHOLD_SHARED;
const SKILL_DISPLAY_TITLE_MAX = SKILL_DISPLAY_TITLE_MAX_LENGTH;
const SKILL_BODY_MAX = SKILL_BODY_MAX_LENGTH;
const SKILL_FILE_PATH_MAX = 500;
const SKILL_NAME_PATTERN = SKILL_NAME_PATTERN_SHARED;
const RELATIVE_PATH_CHARS = /^[a-zA-Z0-9._\-/]+$/;

/**
 * Brand namespaces reserved for Anthropic-published skills and first-party
 * bundles. Matched as prefixes, so `anthropic-helper` is rejected but
 * `research-anthropic-helper` is fine.
 */
const RESERVED_NAME_PREFIXES = ['anthropic-', 'claude-'];

/**
 * Slash-command names that collide with LibreChat / Claude Code CLI commands.
 * A skill with one of these names would shadow a real command in any
 * slash-command UI. Matched exactly (not as prefix).
 */
const RESERVED_NAME_WORDS = new Set([
  'help',
  'clear',
  'compact',
  'model',
  'exit',
  'quit',
  'settings',
  'anthropic',
  'claude',
]);

export function validateSkillName(name: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (typeof name !== 'string' || name.length === 0) {
    issues.push({ field: 'name', code: 'REQUIRED', message: 'Name is required' });
    return issues;
  }
  if (name.length > SKILL_NAME_MAX) {
    issues.push({
      field: 'name',
      code: 'TOO_LONG',
      message: `Name must be ${SKILL_NAME_MAX} characters or less`,
    });
  }
  if (!SKILL_NAME_PATTERN.test(name)) {
    issues.push({
      field: 'name',
      code: 'INVALID_FORMAT',
      message:
        'Name must be kebab-case: start with a lowercase letter or digit and contain only lowercase letters, digits, and hyphens',
    });
  }
  const lowered = name.toLowerCase();
  if (RESERVED_NAME_PREFIXES.some((prefix) => lowered.startsWith(prefix))) {
    issues.push({
      field: 'name',
      code: 'RESERVED_PREFIX',
      message: `Name cannot start with ${RESERVED_NAME_PREFIXES.map((p) => `"${p}"`).join(' or ')}`,
    });
  }
  if (RESERVED_NAME_WORDS.has(lowered)) {
    issues.push({
      field: 'name',
      code: 'RESERVED_WORD',
      message: `"${name}" is a reserved name`,
    });
  }
  return issues;
}

export function validateSkillDescription(description: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (typeof description !== 'string' || description.trim().length === 0) {
    issues.push({
      field: 'description',
      code: 'REQUIRED',
      message: 'Description is required',
    });
    return issues;
  }
  if (description.length > SKILL_DESCRIPTION_MAX) {
    issues.push({
      field: 'description',
      code: 'TOO_LONG',
      message: `Description must be ${SKILL_DESCRIPTION_MAX} characters or less`,
    });
  }
  if (description.trim().length < SKILL_DESCRIPTION_SHORT_THRESHOLD) {
    issues.push({
      field: 'description',
      code: 'TOO_SHORT',
      severity: 'warning',
      message:
        'Short descriptions may cause Claude to miss triggering opportunities — aim for a concrete "when to use this skill" sentence.',
    });
  }
  return issues;
}

export function validateSkillBody(body: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (body !== undefined && typeof body !== 'string') {
    issues.push({ field: 'body', code: 'INVALID_TYPE', message: 'Body must be a string' });
    return issues;
  }
  if (typeof body === 'string' && body.length > SKILL_BODY_MAX) {
    issues.push({
      field: 'body',
      code: 'TOO_LONG',
      message: `Body must be ${SKILL_BODY_MAX} characters or less`,
    });
  }
  return issues;
}

export function validateSkillDisplayTitle(displayTitle: unknown): ValidationIssue[] {
  if (displayTitle === undefined || displayTitle === null) {
    return [];
  }
  if (typeof displayTitle !== 'string') {
    return [
      { field: 'displayTitle', code: 'INVALID_TYPE', message: 'Display title must be a string' },
    ];
  }
  if (displayTitle.length > SKILL_DISPLAY_TITLE_MAX) {
    return [
      {
        field: 'displayTitle',
        code: 'TOO_LONG',
        message: `Display title must be ${SKILL_DISPLAY_TITLE_MAX} characters or less`,
      },
    ];
  }
  return [];
}

/**
 * Validate the top-level `alwaysApply` column input. Mirrors the boolean
 * check on `frontmatter['always-apply']` so a loosely-typed API caller
 * sending `{"alwaysApply": "false"}` (string) gets a clean 400 at the
 * validation boundary instead of relying on Mongoose casting quirks to
 * coerce the value.
 *
 * `undefined` is the only pass-through value (meaning "don't touch this
 * field"). `null` is rejected: PATCH forwards any non-`undefined` value
 * straight into `$set`, so a `null` payload would persist `null` in a
 * boolean column, leaving the skill in a state that is neither "on" nor
 * "off" while `listAlwaysApplySkills` only matches `true`.
 */
export function validateAlwaysApply(alwaysApply: unknown): ValidationIssue[] {
  if (alwaysApply === undefined) {
    return [];
  }
  if (typeof alwaysApply !== 'boolean') {
    return [
      {
        field: 'alwaysApply',
        code: 'INVALID_TYPE',
        message: 'alwaysApply must be a boolean',
      },
    ];
  }
  return [];
}

/**
 * Known fields allowed inside a skill's YAML frontmatter. Anything else is
 * rejected in strict mode. The list is derived from Anthropic's Agent Skills
 * spec plus the fields LibreChat needs to pass through (`name`/`description`
 * are duplicated from the top-level columns because real `SKILL.md` files
 * include them in their frontmatter block).
 */
const ALLOWED_FRONTMATTER_KEYS = new Set<string>([
  'name',
  'description',
  'when-to-use',
  'allowed-tools',
  'arguments',
  'argument-hint',
  'user-invocable',
  'disable-model-invocation',
  'always-apply',
  'alwaysApply',
  'model',
  'effort',
  'context',
  'agent',
  'paths',
  'shell',
  'hooks',
  'version',
  'license',
  'compatibility',
  'metadata',
]);

const FRONTMATTER_MAX_STRING = 2000;
const FRONTMATTER_MAX_ARRAY = 100;
const FRONTMATTER_MAX_DEPTH = 4;

type FrontmatterKind = 'string' | 'number' | 'boolean' | 'stringArray';

const FRONTMATTER_KIND: Record<string, FrontmatterKind | FrontmatterKind[]> = {
  name: 'string',
  description: 'string',
  'when-to-use': 'string',
  'allowed-tools': ['string', 'stringArray'],
  arguments: ['string', 'stringArray'],
  'argument-hint': 'string',
  'user-invocable': 'boolean',
  'disable-model-invocation': 'boolean',
  'always-apply': 'boolean',
  alwaysApply: 'boolean',
  model: 'string',
  effort: ['string', 'number'],
  context: 'string',
  agent: 'string',
  paths: ['string', 'stringArray'],
  shell: 'string',
  version: 'string',
  license: 'string',
  compatibility: 'string',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= FRONTMATTER_MAX_ARRAY &&
    value.every((v) => typeof v === 'string' && v.length <= FRONTMATTER_MAX_STRING)
  );
}

function matchesKind(value: unknown, kind: FrontmatterKind): boolean {
  if (kind === 'string') {
    return typeof value === 'string' && value.length <= FRONTMATTER_MAX_STRING;
  }
  if (kind === 'number') {
    return typeof value === 'number' && Number.isFinite(value);
  }
  if (kind === 'boolean') {
    return typeof value === 'boolean';
  }
  return isStringArray(value);
}

/**
 * Shallow structural sanity check for `hooks`/`metadata` objects. We don't
 * know their full schema yet, so we just verify they are plain objects with
 * JSON-serializable leaf values up to a max depth — enough to block pathological
 * payloads without constraining legitimate frontmatter extensions.
 */
function isJsonSafe(value: unknown, depth: number): boolean {
  if (depth > FRONTMATTER_MAX_DEPTH) {
    return false;
  }
  if (value === null) return true;
  const t = typeof value;
  if (t === 'string') return (value as string).length <= FRONTMATTER_MAX_STRING;
  if (t === 'number') return Number.isFinite(value);
  if (t === 'boolean') return true;
  if (Array.isArray(value)) {
    if (value.length > FRONTMATTER_MAX_ARRAY) return false;
    return value.every((v) => isJsonSafe(v, depth + 1));
  }
  if (isPlainObject(value)) {
    return Object.values(value).every((v) => isJsonSafe(v, depth + 1));
  }
  return false;
}

/**
 * Validate a skill's structured YAML frontmatter. Strict mode: unknown keys
 * are rejected so any expansion of the allowed set is an intentional code
 * change. Known keys are type-checked against `FRONTMATTER_KIND`; `hooks` and
 * `metadata` fall back to a shallow JSON-safety check because their full
 * schemas live outside this module.
 */
export function validateSkillFrontmatter(frontmatter: unknown): ValidationIssue[] {
  if (frontmatter === undefined || frontmatter === null) {
    return [];
  }
  if (!isPlainObject(frontmatter)) {
    return [
      {
        field: 'frontmatter',
        code: 'INVALID_TYPE',
        message: 'Frontmatter must be a plain object',
      },
    ];
  }

  const issues: ValidationIssue[] = [];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (!ALLOWED_FRONTMATTER_KEYS.has(key)) {
      issues.push({
        field: `frontmatter.${key}`,
        code: 'UNKNOWN_KEY',
        message: `"${key}" is not a recognized frontmatter key`,
      });
      continue;
    }

    if (key === 'hooks' || key === 'metadata') {
      if (!isPlainObject(value) || !isJsonSafe(value, 0)) {
        issues.push({
          field: `frontmatter.${key}`,
          code: 'INVALID_SHAPE',
          message: `"${key}" must be a plain JSON-safe object (max depth ${FRONTMATTER_MAX_DEPTH}, max string ${FRONTMATTER_MAX_STRING})`,
        });
      }
      continue;
    }

    const expected = FRONTMATTER_KIND[key];
    if (!expected) {
      continue;
    }
    const kinds = Array.isArray(expected) ? expected : [expected];
    if (!kinds.some((kind) => matchesKind(value, kind))) {
      issues.push({
        field: `frontmatter.${key}`,
        code: 'INVALID_TYPE',
        message: `"${key}" must be ${kinds.join(' or ')}`,
      });
    }
  }
  return issues;
}

export function validateRelativePath(relativePath: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    issues.push({
      field: 'relativePath',
      code: 'REQUIRED',
      message: 'Relative path is required',
    });
    return issues;
  }
  if (relativePath.length > SKILL_FILE_PATH_MAX) {
    issues.push({
      field: 'relativePath',
      code: 'TOO_LONG',
      message: `Relative path must be ${SKILL_FILE_PATH_MAX} characters or less`,
    });
  }
  if (relativePath.startsWith('/') || relativePath.startsWith('\\')) {
    issues.push({
      field: 'relativePath',
      code: 'ABSOLUTE_PATH',
      message: 'Relative path must not start with a slash',
    });
  }
  if (!RELATIVE_PATH_CHARS.test(relativePath)) {
    issues.push({
      field: 'relativePath',
      code: 'INVALID_CHARS',
      message: 'Relative path contains invalid characters',
    });
  }
  const segments = relativePath.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    issues.push({
      field: 'relativePath',
      code: 'TRAVERSAL',
      message: 'Relative path cannot contain empty segments or "." / ".."',
    });
  }
  if (relativePath === 'SKILL.md' || segments[0] === 'SKILL.md') {
    issues.push({
      field: 'relativePath',
      code: 'RESERVED',
      message: 'SKILL.md is managed via the skill body, not file uploads',
    });
  }
  return issues;
}

export function inferSkillFileCategory(
  relativePath: string,
): 'script' | 'reference' | 'asset' | 'other' {
  const [top] = relativePath.split('/');
  if (top === 'scripts') return 'script';
  if (top === 'references') return 'reference';
  if (top === 'assets') return 'asset';
  return 'other';
}

/** ---------- Method factory ---------- */

export interface SkillDeps {
  /** Removes all ACL entries for a resource. Injected from PermissionService. */
  removeAllPermissions: (params: { resourceType: string; resourceId: unknown }) => Promise<void>;
  /** Returns resource IDs solely owned by the given user. From createAclEntryMethods. */
  getSoleOwnedResourceIds: (
    userObjectId: Types.ObjectId,
    resourceTypes: string | string[],
  ) => Promise<Types.ObjectId[]>;
}

export type CreateSkillInput = {
  name: string;
  displayTitle?: string;
  description: string;
  body?: string;
  frontmatter?: Record<string, unknown>;
  category?: string;
  author: Types.ObjectId;
  authorName: string;
  source?: 'inline' | 'github' | 'notion';
  sourceMetadata?: Record<string, unknown>;
  /**
   * When `true`, the skill is auto-primed into every turn. Callers pass this
   * through alongside `frontmatter` so the boolean lands on both the indexed
   * first-class column (queryable) and the raw frontmatter bag (inspectable).
   */
  alwaysApply?: boolean;
  tenantId?: string;
};

export type UpdateSkillInput = {
  name?: string;
  displayTitle?: string;
  description?: string;
  body?: string;
  frontmatter?: Record<string, unknown>;
  category?: string;
  alwaysApply?: boolean;
  source?: 'inline' | 'github' | 'notion';
  sourceMetadata?: Record<string, unknown>;
};

export type GetAuthorSkillByNameParams = {
  name: string;
  author: Types.ObjectId | string;
  tenantId?: string | null;
};

/**
 * Maps the runtime-enforced frontmatter fields onto their first-class
 * column equivalents. Returns only the keys that were explicitly set on the
 * frontmatter so callers can decide whether to write `undefined` (skip the
 * `$set`) versus a concrete value.
 *
 * `allowed-tools` accepts string or string[] per the validator; both are
 * normalized to an array. Empty strings are filtered out so a stray comma
 * in YAML doesn't leak through as `''`.
 */
export function deriveStructuredFrontmatterFields(
  frontmatter: Record<string, unknown> | undefined,
): {
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  allowedTools?: string[];
} {
  if (!frontmatter || typeof frontmatter !== 'object') {
    return {};
  }
  const derived: {
    disableModelInvocation?: boolean;
    userInvocable?: boolean;
    allowedTools?: string[];
  } = {};
  const disableModelInvocationRaw = frontmatter['disable-model-invocation'];
  if (typeof disableModelInvocationRaw === 'boolean') {
    derived.disableModelInvocation = disableModelInvocationRaw;
  }
  const userInvocableRaw = frontmatter['user-invocable'];
  if (typeof userInvocableRaw === 'boolean') {
    derived.userInvocable = userInvocableRaw;
  }
  const allowedToolsRaw = frontmatter['allowed-tools'];
  if (typeof allowedToolsRaw === 'string') {
    /**
     * YAML scalars like `allowed-tools: web_search` are parsed as a single
     * string. Wrap into a one-element array; we deliberately do NOT split
     * on commas — the validator already accepts string-array form and
     * trying to "be helpful" by splitting `"web_search, file_search"`
     * would silently invent semantics the spec doesn't promise.
     */
    if (allowedToolsRaw.length > 0) {
      derived.allowedTools = [allowedToolsRaw];
    }
  } else if (Array.isArray(allowedToolsRaw)) {
    derived.allowedTools = allowedToolsRaw.filter(
      (entry): entry is string => typeof entry === 'string' && entry.length > 0,
    );
  }
  return derived;
}

/**
 * Read-time fallback for skills authored before the structured columns
 * existed: if the column is unset but the matching key is present in
 * `frontmatter`, fill the column in on the returned object so downstream
 * runtime checks (`skill.userInvocable === false`,
 * `skill.disableModelInvocation === true`, `skill.allowedTools`) behave
 * the same way they would for a freshly-created skill.
 *
 * Side-effect-free w.r.t. the DB (no writes), but mutates its argument
 * in place and returns the same reference. Callers passing a `lean()`
 * doc this is fine — the doc is a fresh JS object owned by the caller.
 * When the skill is next updated, `updateSkill` re-derives and persists
 * the columns naturally, so this fallback gradually becomes a no-op.
 *
 * Skills with the columns already populated short-circuit to no-op.
 */
export function backfillDerivedFromFrontmatter<
  T extends {
    frontmatter?: Record<string, unknown>;
    disableModelInvocation?: boolean;
    userInvocable?: boolean;
    allowedTools?: string[];
  },
>(skill: T | null): T | null {
  if (!skill || !skill.frontmatter) {
    return skill;
  }
  const derived = deriveStructuredFrontmatterFields(skill.frontmatter);
  if (skill.disableModelInvocation === undefined && derived.disableModelInvocation !== undefined) {
    skill.disableModelInvocation = derived.disableModelInvocation;
  }
  if (skill.userInvocable === undefined && derived.userInvocable !== undefined) {
    skill.userInvocable = derived.userInvocable;
  }
  if (skill.allowedTools === undefined && derived.allowedTools !== undefined) {
    skill.allowedTools = derived.allowedTools;
  }
  return skill;
}

function getAlwaysApplyFrontmatterValue(
  frontmatter: Record<string, unknown> | undefined,
): boolean | undefined {
  const canonical = frontmatter?.['always-apply'];
  if (typeof canonical === 'boolean') {
    return canonical;
  }
  const camelAlias = frontmatter?.alwaysApply;
  if (typeof camelAlias === 'boolean') {
    return camelAlias;
  }
  return undefined;
}

export type UpsertSkillFileInput = {
  skillId: Types.ObjectId | string;
  relativePath: string;
  file_id: string;
  filename: string;
  filepath: string;
  storageKey?: string;
  storageRegion?: string;
  source: string;
  sourceMetadata?: Record<string, unknown>;
  mimeType: string;
  bytes: number;
  isExecutable?: boolean;
  author: Types.ObjectId;
  tenantId?: string;
};

export type ListSkillsByAccessParams = {
  accessibleIds: Types.ObjectId[];
  category?: string;
  search?: string;
  limit: number;
  cursor?: string | null;
};

export type ListSkillsByAccessResult = {
  /**
   * Summary rows — `body` and `frontmatter` are intentionally omitted at the
   * query projection layer to keep list payloads small. Callers that need the
   * full document must fetch the detail via `getSkillById`.
   */
  skills: Array<ISkillSummary & { _id: Types.ObjectId }>;
  has_more: boolean;
  after: string | null;
};

export type ListAlwaysApplySkillsParams = {
  accessibleIds: Types.ObjectId[];
  /** Max rows to return per page. The caller paginates to fill an active-state budget. */
  limit: number;
  /** Opaque cursor from a prior page. `null` / absent = first page. */
  cursor?: string | null;
};

export type ListAlwaysApplySkillsResult = {
  /**
   * Rows for `alwaysApply: true` skills within `accessibleIds` on this page.
   * Returns `body` eagerly — callers prime the full SKILL.md on every turn,
   * so round-tripping through `getSkillById` per skill would double DB ops.
   */
  skills: Array<{
    _id: Types.ObjectId;
    name: string;
    body: string;
    author: Types.ObjectId;
    allowedTools?: string[];
  }>;
  /** `true` when another page exists beyond this one. */
  has_more: boolean;
  /** Cursor for the next page, or `null` when `has_more` is `false`. */
  after: string | null;
};

export type UpdateSkillResult =
  | {
      status: 'updated';
      skill: ISkill & { _id: Types.ObjectId };
      warnings: ValidationIssue[];
    }
  | { status: 'conflict'; current: ISkill & { _id: Types.ObjectId } }
  | { status: 'not_found' };

export type CreateSkillResult = {
  skill: ISkill & { _id: Types.ObjectId };
  warnings: ValidationIssue[];
};

type BodyAlwaysApplyResult =
  | { status: 'absent' }
  | { status: 'valid'; value: boolean }
  | { status: 'invalid' };

/**
 * Extractor for the `always-apply` / `alwaysApply` flag sitting inside a SKILL.md body's
 * YAML frontmatter block. The REST edit flow lets users rewrite the full
 * SKILL.md text via `update.body` without a structured `frontmatter`
 * object, so this is the only signal we have for "user flipped
 * `always-apply:` or `alwaysApply:` inline in their editor".
 *
 * Returns a discriminated union so callers can tell:
 *  - `absent` — no always-apply key (leave column alone; could be
 *    "user removed the flag" or "user hasn't written it yet" — both
 *    resolve to no-op). An empty value (`always-apply:` with nothing
 *    after the colon) is also treated as absent to allow mid-edit
 *    placeholder states without rejecting a save.
 *  - `valid` — parsed cleanly as `true` / `false` (case-insensitive,
 *    quote-tolerant, YAML inline-comment-tolerant).
 *  - `invalid` — key is present with a non-empty value that isn't a
 *    recognizable boolean (e.g. `tru`, `yes`, `1`). Validation rejects
 *    this rather than silently ignoring so `always-apply: tru` typos
 *    surface as 400s instead of drifting the column from what the
 *    saved SKILL.md text says. When both forms are present, the canonical
 *    `always-apply` form wins because existing files may already rely on it.
 */
function extractAlwaysApplyFromBody(body: string | undefined): BodyAlwaysApplyResult {
  if (typeof body !== 'string' || body.length === 0) {
    return { status: 'absent' };
  }
  const trimmed = body.trim();
  if (!trimmed.startsWith('---')) {
    return { status: 'absent' };
  }
  const after = trimmed.slice(3);
  const closingIdx = after.indexOf('\n---');
  if (closingIdx === -1) {
    return { status: 'absent' };
  }
  const block = after.slice(0, closingIdx);
  let aliasResult: BodyAlwaysApplyResult | undefined;
  for (const line of block.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) {
      continue;
    }
    const key = line.slice(0, colon).trim();
    const normalizedKey = key.toLowerCase();
    if (normalizedKey !== 'always-apply' && normalizedKey !== 'alwaysapply') {
      continue;
    }
    // Strip the YAML inline comment BEFORE unquoting — a line like
    // `always-apply: "true" # note` has both, and if we only handled
    // whole-line quoting first, the quoted branch wouldn't match and
    // the comment-strip would leave `"true"` which parses as invalid.
    let value = stripYamlTrailingComment(line.slice(colon + 1).trim()).trim();
    if (value === '') {
      const result: BodyAlwaysApplyResult = { status: 'absent' };
      if (normalizedKey === 'always-apply') {
        return result;
      }
      aliasResult = result;
      continue;
    }
    if (
      value.length >= 2 &&
      ((value[0] === '"' && value[value.length - 1] === '"') ||
        (value[0] === "'" && value[value.length - 1] === "'"))
    ) {
      value = value.slice(1, -1);
    }
    value = value.trim();
    if (value === '') {
      const result: BodyAlwaysApplyResult = { status: 'absent' };
      if (normalizedKey === 'always-apply') {
        return result;
      }
      aliasResult = result;
      continue;
    }
    const lowered = value.toLowerCase();
    let result: BodyAlwaysApplyResult;
    if (lowered === 'true') {
      result = { status: 'valid', value: true };
    } else if (lowered === 'false') {
      result = { status: 'valid', value: false };
    } else {
      result = { status: 'invalid' };
    }
    if (normalizedKey === 'always-apply') {
      return result;
    }
    aliasResult = result;
  }
  return aliasResult ?? { status: 'absent' };
}

/**
 * Resolve the effective `alwaysApply` boolean for a create/update call.
 *
 * The indexed `alwaysApply` column is the source of truth for auto-priming
 * queries; it can also be carried inline inside the SKILL.md `body` or in
 * the structured `frontmatter` bag. All three surfaces must stay in sync
 * or a skill edit that flips `always-apply:` in the body would leave the
 * column stale and the UI / auto-priming query would use the old value.
 *
 * Precedence:
 *  1. An explicit top-level `alwaysApply` wins (caller overrides).
 *  2. Otherwise, derive from `frontmatter['always-apply']` or the accepted
 *     alias `frontmatter.alwaysApply` when either is a strict boolean.
 *  3. Otherwise, parse `always-apply:` / `alwaysApply:` out of the SKILL.md body
 *     frontmatter block (covers the UI edit flow that sends only
 *     `body` without a structured `frontmatter` object).
 *  4. Otherwise, return `fallback` (typically `false` on create, or the
 *     current column value on update so an update that doesn't touch
 *     any of the three sources leaves the column alone).
 */
function resolveAlwaysApplyFromInput(
  explicit: boolean | undefined,
  frontmatter: Record<string, unknown> | undefined,
  body: string | undefined,
  fallback: boolean,
  /* Callers that have already parsed the body (e.g. because they also
     ran body-level validation) can thread the result in to avoid a
     second parse. Leave undefined to let the helper parse on demand. */
  precomputedBody?: BodyAlwaysApplyResult,
): boolean {
  if (typeof explicit === 'boolean') {
    return explicit;
  }
  const fromFrontmatter = getAlwaysApplyFrontmatterValue(frontmatter);
  if (typeof fromFrontmatter === 'boolean') {
    return fromFrontmatter;
  }
  const fromBody = precomputedBody ?? extractAlwaysApplyFromBody(body);
  if (fromBody.status === 'valid') {
    return fromBody.value;
  }
  return fallback;
}

/**
 * Narrows candidate skill ids to those backed by an existing Skill doc.
 * Existence-only check (no ACL) so pruning an agent allowlist never drops
 * skills the saving user merely can't view. Preserves input order, dedupes,
 * and drops malformed ids — they can't reference anything. Candidates are
 * lowercased before comparison: `isValidObjectIdString` accepts uppercase
 * hex, but `_id.toString()` is always lowercase, and a casing mismatch
 * would silently drop a valid id (and an emptied allowlist means the full
 * catalog — the opposite of the configured scope).
 */
export async function filterExistingSkillIds(
  _mongoose: typeof import('mongoose'),
  skillIds: string[],
): Promise<string[]> {
  const candidates = [...new Set(skillIds.filter(isUuidString).map((id) => id.toLowerCase()))];
  if (candidates.length === 0) {
    return [];
  }
  const rows = await getDb()
    .select({ id: skills.id })
    .from(skills)
    .where(inArray(skills.id, candidates));
  const existing = new Set(rows.map((row) => row.id));
  return candidates.filter((id) => existing.has(id));
}

/**
 * Validate the `always-apply` value that would be derived from the
 * SKILL.md body's inline frontmatter. Only reports an issue when the
 * key is present with an unparseable value — absent / valid / empty
 * all pass silently so mid-edit saves that haven't touched the flag
 * yet don't get rejected. Wired into both `createSkill` and
 * `updateSkill` so a body PATCH carrying `always-apply: tru` (typo)
 * surfaces as 400 instead of drifting the indexed column.
 */
export function validateAlwaysApplyInBody(body: string | undefined): ValidationIssue[] {
  const result = extractAlwaysApplyFromBody(body);
  if (result.status === 'invalid') {
    return [
      {
        field: 'body.frontmatter.alwaysApply',
        code: 'INVALID_TYPE',
        message:
          '"always-apply" or "alwaysApply" in SKILL.md frontmatter must be a boolean (true or false)',
      },
    ];
  }
  return [];
}

export function createSkillMethods(
  _mongoose: typeof import('mongoose'),
  deps: SkillDeps,
): {
  createSkill: (data: CreateSkillInput) => Promise<CreateSkillResult>;
  getSkillById: (id: string | Types.ObjectId) => Promise<(ISkill & { _id: Types.ObjectId }) | null>;
  getSkillByName: (
    name: string,
    accessibleIds: Types.ObjectId[],
    options?: {
      /**
       * Manual paths (`$` popover, always-apply once Phase 5 lands) set
       * this so a same-name newer `userInvocable: false` duplicate can't
       * shadow the older user-invocable doc the popover surfaced.
       * Disable-model-invocation status is irrelevant here — manually-
       * primed disabled skills are explicitly supported (iter 4).
       */
      preferUserInvocable?: boolean;
      /**
       * Model paths (`skill` / `read_file` tool handlers) set this so a
       * same-name newer `disable-model-invocation: true` duplicate can't
       * shadow the cataloged model-invocable doc. User-invocability is
       * irrelevant here — `userInvocable: false` skills are model-only
       * and remain valid model-invocation targets.
       *
       * Both flags fall back to the newest match when no preferred doc
       * exists, so handlers can still fire their explicit-rejection
       * error paths (e.g. "cannot be invoked by the model" in the
       * disabled-only case).
       */
      preferModelInvocable?: boolean;
    },
  ) => Promise<(ISkill & { _id: Types.ObjectId }) | null>;
  getAuthorSkillByName: (
    params: GetAuthorSkillByNameParams,
  ) => Promise<(ISkill & { _id: Types.ObjectId }) | null>;
  listSkillsByAccess: (params: ListSkillsByAccessParams) => Promise<ListSkillsByAccessResult>;
  listAlwaysApplySkills: (
    params: ListAlwaysApplySkillsParams,
  ) => Promise<ListAlwaysApplySkillsResult>;
  updateSkill: (params: {
    id: string;
    expectedVersion: number;
    update: UpdateSkillInput;
  }) => Promise<UpdateSkillResult>;
  deleteSkill: (id: string) => Promise<{ deleted: boolean }>;
  deleteUserSkills: (userId: Types.ObjectId | string) => Promise<number>;
  findSkillBySourceIdentity: (params: {
    source: 'github' | 'notion';
    upstreamId: string;
    tenantId?: string;
  }) => Promise<(ISkill & { _id: Types.ObjectId }) | null>;
  listSkillsBySource: (params: {
    source: 'github' | 'notion';
    sourceId: string;
  }) => Promise<Array<ISkill & { _id: Types.ObjectId }>>;
  listSkillFiles: (
    skillId: Types.ObjectId | string,
  ) => Promise<Array<ISkillFile & { _id: Types.ObjectId }>>;
  upsertSkillFile: (row: UpsertSkillFileInput) => Promise<ISkillFile & { _id: Types.ObjectId }>;
  deleteSkillFile: (
    skillId: Types.ObjectId | string,
    relativePath: string,
  ) => Promise<{ deleted: boolean }>;
  getSkillFileByPath: (
    skillId: Types.ObjectId | string,
    relativePath: string,
  ) => Promise<(ISkillFile & { _id: Types.ObjectId }) | null>;
  updateSkillFileContent: (
    skillId: Types.ObjectId | string,
    relativePath: string,
    update: { content?: string; isBinary?: boolean },
  ) => Promise<void>;
  updateSkillFileCodeEnvIds: (
    updates: Array<{
      skillId: Types.ObjectId | string;
      relativePath: string;
      codeEnvRef: CodeEnvRef;
    }>,
  ) => Promise<{ matchedCount: number; modifiedCount: number }>;
  /**
   * Narrows candidate skill ids to those backed by an existing Skill row (existence-only, no ACL).
   * Exposed on the method set so `api/` sites that previously read `mongoose.models.Skill` directly
   * (SkillStatesController orphan pruning) reach the PG DAL instead.
   */
  filterExistingSkillIds: (skillIds: string[]) => Promise<string[]>;
} {
  type SkillRow = typeof skills.$inferSelect;
  type SkillFileRow = typeof skillFiles.$inferSelect;

  /**
   * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape here and
   * presented as the P0 client-contract type (a plain object with string ids at runtime).
   */
  function toLean<T>(value: object): T {
    return value as T;
  }

  /** Maps a `skills` row to the lean `ISkill` read contract (`id`→`_id` uuid string, `null`s dropped). */
  function toSkillDoc(row: SkillRow): ISkill & { _id: Types.ObjectId } {
    return toLean<ISkill & { _id: Types.ObjectId }>(
      stripNulls({
        _id: row.id,
        name: row.name,
        displayTitle: row.displayTitle,
        description: row.description,
        body: row.body,
        frontmatter: row.frontmatter,
        disableModelInvocation: row.disableModelInvocation,
        userInvocable: row.userInvocable,
        allowedTools: row.allowedTools,
        category: row.category,
        author: row.author,
        authorName: row.authorName,
        version: row.version,
        source: row.source,
        sourceMetadata: row.sourceMetadata,
        fileCount: row.fileCount,
        alwaysApply: row.alwaysApply,
        tenantId: row.tenantId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }),
    );
  }

  /**
   * Maps a `skill_files` row to the lean `ISkillFile` read contract (`id`→`_id`, `file_id` keeps its
   * snake-case contract name, `null`s dropped). `content` is elided unless `includeContent` (parity
   * with the Mongo `select('-content')` projection on list reads).
   */
  function toSkillFileDoc(
    row: SkillFileRow,
    options: { includeContent: boolean },
  ): ISkillFile & { _id: Types.ObjectId } {
    return toLean<ISkillFile & { _id: Types.ObjectId }>(
      stripNulls({
        _id: row.id,
        skillId: row.skillId,
        relativePath: row.relativePath,
        file_id: row.fileId,
        filename: row.filename,
        filepath: row.filepath,
        storageKey: row.storageKey,
        storageRegion: row.storageRegion,
        source: row.source,
        sourceMetadata: row.sourceMetadata,
        mimeType: row.mimeType,
        bytes: row.bytes,
        category: row.category,
        isExecutable: row.isExecutable,
        author: row.author,
        content: options.includeContent ? row.content : null,
        isBinary: row.isBinary,
        codeEnvRef: row.codeEnvRef,
        tenantId: row.tenantId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }),
    );
  }

  /** Escapes `LIKE`/`ILIKE` wildcards so a user's search term matches literally. */
  function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  }

  /** Builds a `'{...}'::text[]` literal body (avoids array-parameter binding ambiguity). */
  function textArrayLiteral(values: string[]): string {
    return `{${values.map((v) => `"${v.replace(/(["\\])/g, '\\$1')}"`).join(',')}}`;
  }

  /** Resolves the `tenant_id` to persist/match: an explicit param wins, else the ambient context. */
  function resolveTenant(tenantId?: string | null): string {
    return tenantId ?? getInsertTenantId();
  }

  /** Builds the accessible-ids + optional category/search `WHERE` predicates for skill listings. */
  function buildSkillConds(
    params: Pick<ListSkillsByAccessParams, 'accessibleIds' | 'category' | 'search'>,
  ): SQL[] {
    const conds: SQL[] = [
      inArray(
        skills.id,
        params.accessibleIds.map((id) => String(id)),
      ),
    ];
    if (params.category && params.category.length > 0) {
      conds.push(eq(skills.category, params.category));
    }
    if (params.search && params.search.length > 0) {
      const pattern = `%${escapeLike(params.search)}%`;
      conds.push(
        or(
          ilike(skills.name, pattern),
          ilike(skills.description, pattern),
          ilike(skills.displayTitle, pattern),
        )!,
      );
    }
    return conds;
  }

  function decodeCursor(cursor: string | null | undefined): { updatedAt: Date; id: string } | null {
    if (!cursor || cursor === 'undefined' || cursor === 'null') {
      return null;
    }
    try {
      const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as {
        updatedAt?: string;
        _id?: string;
      };
      if (
        !decoded.updatedAt ||
        !decoded._id ||
        Number.isNaN(new Date(decoded.updatedAt).getTime()) ||
        !isUuidString(decoded._id)
      ) {
        return null;
      }
      return { updatedAt: new Date(decoded.updatedAt), id: decoded._id };
    } catch (error) {
      logger.warn(`[skill.decodeCursor] Invalid cursor: ${(error as Error).message}`);
      return null;
    }
  }

  function encodeCursor(row: { updatedAt: Date; id: string }): string {
    return Buffer.from(
      JSON.stringify({ updatedAt: row.updatedAt.toISOString(), _id: row.id }),
    ).toString('base64');
  }

  /** Keyset predicate: rows strictly after the cursor under `(updated_at DESC, id ASC)` ordering. */
  function cursorPredicate(cursor: { updatedAt: Date; id: string }): SQL {
    return sql`(${skills.updatedAt} < ${cursor.updatedAt} OR (${skills.updatedAt} = ${cursor.updatedAt} AND ${skills.id} > ${cursor.id}))`;
  }

  async function createSkill(data: CreateSkillInput): Promise<CreateSkillResult> {
    /* Parse body's always-apply status once — reused for validation
       (below) and derivation in `resolveAlwaysApplyFromInput`. Avoids
       parsing the same YAML frontmatter block twice per create. */
    const bodyAlwaysApply =
      data.body !== undefined ? extractAlwaysApplyFromBody(data.body) : undefined;
    const issues: ValidationIssue[] = [
      ...validateSkillName(data.name),
      ...validateSkillDescription(data.description),
      ...validateSkillBody(data.body),
      ...validateSkillDisplayTitle(data.displayTitle),
      ...validateSkillFrontmatter(data.frontmatter),
      ...validateAlwaysApply(data.alwaysApply),
    ];
    /* Body-level `always-apply:` only needs to be well-formed when a
       higher-precedence source won't override it (see
       `resolveAlwaysApplyFromInput` for the cascade). A caller sending
       an explicit top-level `alwaysApply` or a structured
       an always-apply value in structured `frontmatter` has the body value overridden at
       derivation time, so rejecting them for a typo they aren't relying
       on would be user-hostile. */
    if (
      bodyAlwaysApply?.status === 'invalid' &&
      typeof data.alwaysApply !== 'boolean' &&
      getAlwaysApplyFrontmatterValue(data.frontmatter) === undefined
    ) {
      issues.push({
        field: 'body.frontmatter.alwaysApply',
        code: 'INVALID_TYPE',
        message:
          '"always-apply" or "alwaysApply" in SKILL.md frontmatter must be a boolean (true or false)',
      });
    }
    const { errors, warnings } = partitionIssues(issues);
    if (errors.length > 0) {
      const error = new Error('Skill validation failed');
      (error as Error & { issues?: ValidationIssue[]; code?: string }).issues = errors;
      (error as Error & { code?: string }).code = 'SKILL_VALIDATION_FAILED';
      throw error;
    }

    // Application-level uniqueness check on (name, author, tenantId). The unique index is the
    // persistent guarantee; this pre-check produces the fabricated name-conflict contract (p2-
    // conventions §3) — `code = 11000` (Mongo dup-key parity) and `sqlState = '23505'` (PG parity).
    const tenantId = resolveTenant(data.tenantId);
    const existing = await getDb()
      .select({ id: skills.id })
      .from(skills)
      .where(
        and(
          eq(skills.name, data.name),
          eq(skills.author, String(data.author)),
          eq(skills.tenantId, tenantId),
        ),
      )
      .limit(1);
    if (existing.length > 0) {
      const error = new Error(`A skill with name "${data.name}" already exists for this author`);
      (error as Error & { code?: string | number }).code = 11000;
      (error as Error & { sqlState?: string }).sqlState = '23505';
      throw error;
    }

    const derived = deriveStructuredFrontmatterFields(data.frontmatter);
    const [row] = await getDb()
      .insert(skills)
      .values({
        id: newId(),
        name: data.name,
        displayTitle: data.displayTitle,
        description: data.description,
        body: data.body ?? '',
        frontmatter: data.frontmatter ?? {},
        category: data.category ?? '',
        author: String(data.author),
        authorName: data.authorName,
        version: 1,
        source: data.source ?? 'inline',
        sourceMetadata: data.sourceMetadata,
        fileCount: 0,
        alwaysApply: resolveAlwaysApplyFromInput(
          data.alwaysApply,
          data.frontmatter,
          data.body,
          false,
          bodyAlwaysApply,
        ),
        tenantId,
        ...derived,
      })
      .returning();
    return { skill: toSkillDoc(row), warnings };
  }

  async function getSkillById(
    id: string | Types.ObjectId,
  ): Promise<(ISkill & { _id: Types.ObjectId }) | null> {
    const idStr = typeof id === 'string' ? id : String(id);
    if (!isUuidString(idStr)) {
      return null;
    }
    const [row] = await getDb().select().from(skills).where(eq(skills.id, idStr)).limit(1);
    return row ? toSkillDoc(row) : null;
  }

  async function getSkillByName(
    name: string,
    accessibleIds: Types.ObjectId[],
    options?: {
      /**
       * Manual paths (`$` popover, always-apply once Phase 5 lands) set
       * this so a same-name newer `userInvocable: false` duplicate can't
       * shadow the older user-invocable doc the popover surfaced.
       * Disable-model-invocation status is irrelevant here — manually-
       * primed disabled skills are explicitly supported (iter 4).
       */
      preferUserInvocable?: boolean;
      /**
       * Model paths (`skill` / `read_file` tool handlers) set this so a
       * same-name newer `disable-model-invocation: true` duplicate can't
       * shadow the cataloged model-invocable doc. User-invocability is
       * irrelevant here — `userInvocable: false` skills are model-only
       * and remain valid model-invocation targets.
       *
       * Both flags fall back to the newest match when no preferred doc
       * exists, so handlers can still fire their explicit-rejection
       * error paths (e.g. "cannot be invoked by the model" in the
       * disabled-only case).
       */
      preferModelInvocable?: boolean;
    },
  ): Promise<(ISkill & { _id: Types.ObjectId }) | null> {
    const ids = accessibleIds.map((id) => String(id));
    const preferUserInvocable = options?.preferUserInvocable === true;
    const preferModelInvocable = options?.preferModelInvocable === true;
    /* Single-doc fast path when no preference is requested — preserves
       the previous performance characteristics for callers that just
       want "newest match". */
    if (!preferUserInvocable && !preferModelInvocable) {
      const [row] = await getDb()
        .select()
        .from(skills)
        .where(and(eq(skills.name, name), inArray(skills.id, ids)))
        .orderBy(desc(skills.updatedAt))
        .limit(1);
      return row ? backfillDerivedFromFrontmatter(toSkillDoc(row)) : null;
    }
    /* Multi-doc path: fetch all matching docs (typically 1, rarely 2+
       across same-name duplicates) and pick the first satisfying the
       caller's preference; fall back to newest. */
    const rows = await getDb()
      .select()
      .from(skills)
      .where(and(eq(skills.name, name), inArray(skills.id, ids)))
      .orderBy(desc(skills.updatedAt));
    if (rows.length === 0) {
      return null;
    }
    const docs = rows.map((row) => backfillDerivedFromFrontmatter(toSkillDoc(row))!);
    const preferred = docs.find((d) => {
      if (preferUserInvocable && d.userInvocable === false) {
        return false;
      }
      if (preferModelInvocable && d.disableModelInvocation === true) {
        return false;
      }
      return true;
    });
    return preferred ?? docs[0];
  }

  async function getAuthorSkillByName(
    params: GetAuthorSkillByNameParams,
  ): Promise<(ISkill & { _id: Types.ObjectId }) | null> {
    const [row] = await getDb()
      .select()
      .from(skills)
      .where(
        and(
          eq(skills.name, params.name),
          eq(skills.author, String(params.author)),
          eq(skills.tenantId, resolveTenant(params.tenantId)),
        ),
      )
      .orderBy(desc(skills.updatedAt))
      .limit(1);
    return row ? backfillDerivedFromFrontmatter(toSkillDoc(row)) : null;
  }

  async function listSkillsByAccess(
    params: ListSkillsByAccessParams,
  ): Promise<ListSkillsByAccessResult> {
    const limit = Math.min(Math.max(1, params.limit || 20), 100);
    const conds = buildSkillConds(params);
    const cursor = decodeCursor(params.cursor);
    if (cursor) {
      conds.push(cursorPredicate(cursor));
    }

    /* `body` and `frontmatter` are deliberately NOT projected (summary payload). The structured
       columns are always populated by `createSkill` / `updateSkill`, so no read-time frontmatter
       backfill is needed on summaries. */
    const rows = await getDb()
      .select({
        id: skills.id,
        name: skills.name,
        displayTitle: skills.displayTitle,
        description: skills.description,
        category: skills.category,
        author: skills.author,
        authorName: skills.authorName,
        version: skills.version,
        source: skills.source,
        sourceMetadata: skills.sourceMetadata,
        fileCount: skills.fileCount,
        alwaysApply: skills.alwaysApply,
        tenantId: skills.tenantId,
        disableModelInvocation: skills.disableModelInvocation,
        userInvocable: skills.userInvocable,
        allowedTools: skills.allowedTools,
        createdAt: skills.createdAt,
        updatedAt: skills.updatedAt,
      })
      .from(skills)
      .where(and(...conds))
      .orderBy(desc(skills.updatedAt), asc(skills.id))
      .limit(limit + 1);

    const has_more = rows.length > limit;
    const sliced = has_more ? rows.slice(0, limit) : rows;
    const last = sliced[sliced.length - 1];
    const after =
      has_more && last ? encodeCursor({ updatedAt: last.updatedAt, id: last.id }) : null;

    const summaries = sliced.map((row) => {
      const { id, ...rest } = row;
      return toLean<ISkillSummary & { _id: Types.ObjectId }>(stripNulls({ ...rest, _id: id }));
    });
    return { skills: summaries, has_more, after };
  }

  async function listAlwaysApplySkills(
    params: ListAlwaysApplySkillsParams,
  ): Promise<ListAlwaysApplySkillsResult> {
    if (!params.accessibleIds.length) {
      return { skills: [], has_more: false, after: null };
    }
    const limit = Math.min(Math.max(1, params.limit || 20), 100);
    const conds: SQL[] = [
      inArray(
        skills.id,
        params.accessibleIds.map((id) => String(id)),
      ),
      eq(skills.alwaysApply, true),
    ];
    const cursor = decodeCursor(params.cursor);
    if (cursor) {
      conds.push(cursorPredicate(cursor));
    }

    const rows = await getDb()
      .select({
        id: skills.id,
        name: skills.name,
        body: skills.body,
        author: skills.author,
        updatedAt: skills.updatedAt,
        allowedTools: skills.allowedTools,
      })
      .from(skills)
      .where(and(...conds))
      .orderBy(desc(skills.updatedAt), asc(skills.id))
      .limit(limit + 1);

    const has_more = rows.length > limit;
    const sliced = has_more ? rows.slice(0, limit) : rows;
    const last = sliced[sliced.length - 1];
    const after =
      has_more && last ? encodeCursor({ updatedAt: last.updatedAt, id: last.id }) : null;

    /**
     * `allowedTools` is projected alongside `name`/`body`/`author` so the always-apply prime
     * pipeline can union skill-declared tool allowlists into the agent's effective tool set for
     * the turn — same symmetry as the manual-prime path. `stripNulls` drops a NULL `allowedTools`
     * so it reads back as absent (Mongo `undefined` parity).
     */
    const skillsOut = sliced.map((row) =>
      toLean<ListAlwaysApplySkillsResult['skills'][number]>(
        stripNulls({
          _id: row.id,
          name: row.name,
          body: row.body ?? '',
          author: row.author,
          allowedTools: row.allowedTools,
        }),
      ),
    );

    return { skills: skillsOut, has_more, after };
  }

  async function updateSkill(params: {
    id: string;
    expectedVersion: number;
    update: UpdateSkillInput;
  }): Promise<UpdateSkillResult> {
    const { id, expectedVersion, update } = params;
    if (!isUuidString(id)) {
      return { status: 'not_found' };
    }

    /* Parse body's always-apply status once — reused for validation
       (precedence-aware, below) and the derivation cascade further
       down. Avoids parsing the same YAML frontmatter block twice per
       update. */
    const bodyAlwaysApply =
      update.body !== undefined ? extractAlwaysApplyFromBody(update.body) : undefined;
    const issues: ValidationIssue[] = [];
    if (update.name !== undefined) issues.push(...validateSkillName(update.name));
    if (update.description !== undefined)
      issues.push(...validateSkillDescription(update.description));
    if (update.body !== undefined) issues.push(...validateSkillBody(update.body));
    if (update.displayTitle !== undefined)
      issues.push(...validateSkillDisplayTitle(update.displayTitle));
    if (update.frontmatter !== undefined)
      issues.push(...validateSkillFrontmatter(update.frontmatter));
    if (update.alwaysApply !== undefined) issues.push(...validateAlwaysApply(update.alwaysApply));
    /* Body-level `always-apply:` only needs to be well-formed when a
       higher-precedence source won't override it (see
       `resolveAlwaysApplyFromInput` for precedence). Rejecting a typo
       the caller is already overriding would be user-hostile, and the
       body-inline derivation branch below is skipped for those
       payloads anyway. */
    if (
      bodyAlwaysApply?.status === 'invalid' &&
      update.alwaysApply === undefined &&
      getAlwaysApplyFrontmatterValue(update.frontmatter) === undefined
    ) {
      issues.push({
        field: 'body.frontmatter.alwaysApply',
        code: 'INVALID_TYPE',
        message:
          '"always-apply" or "alwaysApply" in SKILL.md frontmatter must be a boolean (true or false)',
      });
    }
    const { errors, warnings } = partitionIssues(issues);
    if (errors.length > 0) {
      const error = new Error('Skill validation failed');
      (error as Error & { issues?: ValidationIssue[]; code?: string }).issues = errors;
      (error as Error & { code?: string }).code = 'SKILL_VALIDATION_FAILED';
      throw error;
    }

    const setValues: PgUpdateSetSource<typeof skills> = {};
    if (update.name !== undefined) setValues.name = update.name;
    if (update.displayTitle !== undefined) setValues.displayTitle = update.displayTitle;
    if (update.description !== undefined) setValues.description = update.description;
    if (update.body !== undefined) setValues.body = update.body;
    if (update.source !== undefined) setValues.source = update.source;
    if (update.sourceMetadata !== undefined) setValues.sourceMetadata = update.sourceMetadata;
    if (update.frontmatter !== undefined) {
      setValues.frontmatter = update.frontmatter;
      /**
       * Derived columns track frontmatter — when frontmatter changes, the derived view must
       * follow. Fields the new frontmatter omits reset to the column default (`disableModelInvocation`
       * → false, `userInvocable` → true) or NULL (`allowedTools`), so removing
       * `disable-model-invocation` from a SKILL.md re-enables model invocation on the next save.
       */
      const derived = deriveStructuredFrontmatterFields(update.frontmatter);
      setValues.disableModelInvocation = derived.disableModelInvocation ?? false;
      setValues.userInvocable = derived.userInvocable ?? true;
      setValues.allowedTools = derived.allowedTools ?? null;
    }
    if (update.category !== undefined) setValues.category = update.category;
    /**
     * Keep the indexed `alwaysApply` column in sync with whatever the update
     * is carrying: an explicit top-level `alwaysApply` always wins; a
     * structured `frontmatter` with `always-apply: true/false` or the
     * accepted `alwaysApply` alias is next; and a `body` update is scanned last for an inline `always-apply:` line
     * inside the SKILL.md frontmatter block. The body path is load-bearing
     * for the REST edit flow — the current UI sends `body` without a
     * parallel `frontmatter` object, so inline edits to `always-apply:` / `alwaysApply:`
     * would otherwise leave the column stale and auto-priming / pin
     * badges would keep using the old value.
     *
     * When a `body` is submitted with NO `always-apply:` line (e.g. the
     * user removed the line from SKILL.md), that counts as a positive
     * declaration of "not always-apply" — the column flips to `false`.
     * Leaving it untouched would leave a skill that was once always-apply
     * silently auto-priming even after its own SKILL.md no longer
     * declares the flag.
     *
     * Important: the gates key off the *presence of an always-apply value*
     * at each level, not the presence of the parent field. An API caller
     * that sends both `body` and an unrelated `frontmatter` bag (e.g.
     * editing category + rewriting SKILL.md in one PATCH) still gets the
     * body-inline flag respected because no structured always-apply key
     * is absent in that payload.
     */
    let derivedAlwaysApply: boolean | undefined;
    if (update.alwaysApply !== undefined) {
      derivedAlwaysApply = update.alwaysApply;
    }
    if (derivedAlwaysApply === undefined && update.frontmatter !== undefined) {
      const fromFrontmatter = getAlwaysApplyFrontmatterValue(update.frontmatter);
      if (typeof fromFrontmatter === 'boolean') {
        derivedAlwaysApply = fromFrontmatter;
      }
    }
    if (derivedAlwaysApply === undefined && bodyAlwaysApply !== undefined) {
      if (bodyAlwaysApply.status === 'valid') {
        derivedAlwaysApply = bodyAlwaysApply.value;
      } else if (bodyAlwaysApply.status === 'absent') {
        /* An `absent` result means the user submitted a new body that
           declares no `always-apply:` key (either the key was removed or
           no frontmatter block was ever there). The body is the
           authoritative source for this skill's declared state: editing
           it to drop the flag intends to turn auto-priming off, so flip
           the column to `false`. Without this, a skill that was once
           `alwaysApply: true` would keep auto-priming after the user
           removed the declaration from SKILL.md — a persistent,
           invisible mismatch between the file and runtime behavior.
           `invalid` is rejected upstream by `validateAlwaysApplyInBody`
           so this branch only handles the legitimate absence case. */
        derivedAlwaysApply = false;
      }
    }
    if (derivedAlwaysApply !== undefined) {
      setValues.alwaysApply = derivedAlwaysApply;
    }

    const [row] = await getDb()
      .update(skills)
      .set({ ...setValues, version: sql`${skills.version} + 1` })
      .where(and(eq(skills.id, id), eq(skills.version, expectedVersion)))
      .returning();

    if (row) {
      return { status: 'updated', skill: toSkillDoc(row), warnings };
    }

    const [current] = await getDb().select().from(skills).where(eq(skills.id, id)).limit(1);
    if (!current) {
      return { status: 'not_found' };
    }
    return { status: 'conflict', current: toSkillDoc(current) };
  }

  /**
   * Removes deleted skill ids from every agent's `skills` allowlist. A dangling
   * id is invisible in the builder yet keeps the allowlist non-empty, so the
   * runtime scopes the catalog to an empty intersection and the agent silently
   * loses all skills. Direct `updateMany` on purpose: hygiene, not an authored
   * edit — no version entry, timestamps untouched.
   *
   * Ids are lowercased first: allowlists store canonical `_id.toString()`
   * values, and an uppercase-but-valid id would delete the Skill doc yet
   * leave the dangling entry behind.
   *
   * Agents whose ENTIRE allowlist is being deleted fail closed instead:
   * an emptied allowlist with `skills_enabled: true` means the full
   * accessible catalog at runtime, so a plain `$pull` would silently widen
   * a deliberately restricted agent. Disabling skills preserves the
   * restriction until an author makes a new explicit choice.
   */
  async function removeSkillsFromAgentAllowlists(skillIds: string[]): Promise<void> {
    if (skillIds.length === 0) {
      return;
    }
    const ids = skillIds.map((id) => id.toLowerCase());
    const arr = sql`${textArrayLiteral(ids)}::text[]`;
    try {
      const db = getDb();
      /* Agents whose ENTIRE allowlist ⊆ deleted ids fail closed (empty + disabled). No-bump:
         `updated_at = updated_at` preserves the cursor-ordering column (p2-schema §1.4). */
      await db
        .update(agents)
        .set({
          skills: sql`'{}'::text[]`,
          skillsEnabled: false,
          updatedAt: sql`${agents.updatedAt}`,
        })
        .where(sql`cardinality(${agents.skills}) >= 1 AND ${agents.skills} <@ ${arr}`);
      /* Remaining agents (mixed allowlists): pull just the deleted ids. */
      await db
        .update(agents)
        .set({
          skills: sql`COALESCE((SELECT array_agg(s) FROM unnest(${agents.skills}) AS s WHERE s <> ALL(${arr})), '{}'::text[])`,
          updatedAt: sql`${agents.updatedAt}`,
        })
        .where(sql`${agents.skills} && ${arr}`);
    } catch (error) {
      logger.error(
        '[removeSkillsFromAgentAllowlists] Error pruning agent skill allowlists:',
        error,
      );
    }
  }

  async function deleteSkill(id: string): Promise<{ deleted: boolean }> {
    if (!isUuidString(id)) {
      return { deleted: false };
    }
    /* `skill_files` cascade with the row via FK ON DELETE CASCADE (p2-schema §2d). */
    const deleted = await getDb()
      .delete(skills)
      .where(eq(skills.id, id))
      .returning({ id: skills.id });
    if (deleted.length === 0) {
      return { deleted: false };
    }
    await removeSkillsFromAgentAllowlists([id]);
    try {
      await deps.removeAllPermissions({ resourceType: ResourceType.SKILL, resourceId: id });
    } catch (error) {
      logger.error(`[deleteSkill] Error removing permissions for ${id}:`, error);
    }
    return { deleted: true };
  }

  async function deleteUserSkills(userId: Types.ObjectId | string): Promise<number> {
    const soleOwned = await deps.getSoleOwnedResourceIds(
      userId as Types.ObjectId,
      ResourceType.SKILL,
    );
    if (soleOwned.length === 0) {
      return 0;
    }
    const ids = soleOwned.map((rid) => String(rid));
    /* `skill_files` cascade with the rows via FK ON DELETE CASCADE. */
    const deleted = await getDb()
      .delete(skills)
      .where(inArray(skills.id, ids))
      .returning({ id: skills.id });
    await removeSkillsFromAgentAllowlists(ids);
    await Promise.allSettled(
      ids.map((rid) =>
        deps
          .removeAllPermissions({ resourceType: ResourceType.SKILL, resourceId: rid })
          .catch((error) =>
            logger.error(`[deleteUserSkills] Error removing permissions for ${rid}:`, error),
          ),
      ),
    );
    return deleted.length;
  }

  async function findSkillBySourceIdentity(params: {
    source: 'github' | 'notion';
    upstreamId: string;
    tenantId?: string;
  }): Promise<(ISkill & { _id: Types.ObjectId }) | null> {
    const [row] = await getDb()
      .select()
      .from(skills)
      .where(
        and(
          eq(skills.source, params.source),
          sql`${skills.sourceMetadata}->>'upstreamId' = ${params.upstreamId}`,
          eq(skills.tenantId, resolveTenant(params.tenantId)),
        ),
      )
      .limit(1);
    return row ? toSkillDoc(row) : null;
  }

  async function listSkillsBySource(params: {
    source: 'github' | 'notion';
    sourceId: string;
  }): Promise<Array<ISkill & { _id: Types.ObjectId }>> {
    const rows = await getDb()
      .select()
      .from(skills)
      .where(
        and(
          eq(skills.source, params.source),
          sql`${skills.sourceMetadata}->>'sourceId' = ${params.sourceId}`,
        ),
      );
    return rows.map(toSkillDoc);
  }

  /**
   * Atomically bumps `skills.version` and adjusts `file_count` by `delta` in one UPDATE (`delta` is
   * `+1` on insert, `-1` on delete, `0` on in-place replace). `updated_at` bumps via `$onUpdate`
   * (parity with the Mongo `timestamps: true` behavior on the file-count write).
   */
  async function bumpSkillVersionAndAdjustFileCount(
    skillId: Types.ObjectId | string,
    delta: number,
  ): Promise<void> {
    const setValues: PgUpdateSetSource<typeof skills> = {
      version: sql`${skills.version} + 1`,
    };
    if (delta !== 0) {
      setValues.fileCount = sql`${skills.fileCount} + ${delta}`;
    }
    await getDb()
      .update(skills)
      .set(setValues)
      .where(eq(skills.id, String(skillId)));
  }

  async function listSkillFiles(
    skillId: Types.ObjectId | string,
  ): Promise<Array<ISkillFile & { _id: Types.ObjectId }>> {
    const rows = await getDb()
      .select()
      .from(skillFiles)
      .where(eq(skillFiles.skillId, String(skillId)))
      .orderBy(asc(skillFiles.relativePath));
    return rows.map((row) => toSkillFileDoc(row, { includeContent: false }));
  }

  async function upsertSkillFile(
    row: UpsertSkillFileInput,
  ): Promise<ISkillFile & { _id: Types.ObjectId }> {
    const issues = validateRelativePath(row.relativePath);
    if (issues.length > 0) {
      const error = new Error('Skill file validation failed');
      (error as Error & { issues?: ValidationIssue[]; code?: string }).issues = issues;
      (error as Error & { code?: string }).code = 'SKILL_FILE_VALIDATION_FAILED';
      throw error;
    }
    const category = inferSkillFileCategory(row.relativePath);
    /* A re-upload replaces the row's contents, so `content`/`is_binary`/`code_env_ref` are cleared
       (NULL) on both the insert and conflict-update paths — a stale cache pointer would resolve to
       the OLD bytes. `xmax = 0` distinguishes a fresh insert (delta +1) from a replace (delta 0). */
    const [saved] = await getDb()
      .insert(skillFiles)
      .values({
        id: newId(),
        skillId: String(row.skillId),
        relativePath: row.relativePath,
        fileId: row.file_id,
        filename: row.filename,
        filepath: row.filepath,
        storageKey: row.storageKey,
        storageRegion: row.storageRegion,
        source: row.source,
        sourceMetadata: row.sourceMetadata,
        mimeType: row.mimeType,
        bytes: row.bytes,
        category,
        isExecutable: row.isExecutable ?? false,
        author: String(row.author),
        content: null,
        isBinary: null,
        codeEnvRef: null,
        tenantId: resolveTenant(row.tenantId),
      })
      .onConflictDoUpdate({
        target: [skillFiles.skillId, skillFiles.relativePath],
        set: {
          fileId: row.file_id,
          filename: row.filename,
          filepath: row.filepath,
          storageKey: row.storageKey ?? null,
          storageRegion: row.storageRegion ?? null,
          source: row.source,
          sourceMetadata: row.sourceMetadata ?? null,
          mimeType: row.mimeType,
          bytes: row.bytes,
          category,
          isExecutable: row.isExecutable ?? false,
          author: String(row.author),
          content: null,
          isBinary: null,
          codeEnvRef: null,
        },
      })
      .returning({
        ...getTableColumns(skillFiles),
        wasInserted: sql<boolean>`xmax::text::bigint = 0`,
      });
    if (!saved) {
      const error = new Error('Skill file upsert failed to read the saved file row');
      (error as Error & { code?: string }).code = 'SKILL_FILE_UPSERT_NOT_FOUND';
      throw error;
    }
    const { wasInserted, ...fileRow } = saved;
    await bumpSkillVersionAndAdjustFileCount(row.skillId, wasInserted ? 1 : 0);
    return toSkillFileDoc(fileRow, { includeContent: true });
  }

  async function deleteSkillFile(
    skillId: Types.ObjectId | string,
    relativePath: string,
  ): Promise<{ deleted: boolean }> {
    const deleted = await getDb()
      .delete(skillFiles)
      .where(
        and(eq(skillFiles.skillId, String(skillId)), eq(skillFiles.relativePath, relativePath)),
      )
      .returning({ id: skillFiles.id });
    if (deleted.length === 0) {
      return { deleted: false };
    }
    await bumpSkillVersionAndAdjustFileCount(skillId, -1);
    return { deleted: true };
  }

  async function getSkillFileByPath(
    skillId: Types.ObjectId | string,
    relativePath: string,
  ): Promise<(ISkillFile & { _id: Types.ObjectId }) | null> {
    const [row] = await getDb()
      .select()
      .from(skillFiles)
      .where(
        and(eq(skillFiles.skillId, String(skillId)), eq(skillFiles.relativePath, relativePath)),
      )
      .limit(1);
    return row ? toSkillFileDoc(row, { includeContent: true }) : null;
  }

  async function updateSkillFileContent(
    skillId: Types.ObjectId | string,
    relativePath: string,
    update: { content?: string; isBinary?: boolean },
  ): Promise<void> {
    const setValues: PgUpdateSetSource<typeof skillFiles> = {};
    if (update.content !== undefined) {
      setValues.content = update.content;
    }
    if (update.isBinary !== undefined) {
      setValues.isBinary = update.isBinary;
    }
    if (Object.keys(setValues).length === 0) {
      return;
    }
    await getDb()
      .update(skillFiles)
      .set(setValues)
      .where(
        and(eq(skillFiles.skillId, String(skillId)), eq(skillFiles.relativePath, relativePath)),
      );
  }

  /**
   * Persists code-env cache pointers per skill file. The returned `{matchedCount, modifiedCount}`
   * lets callers warn on partial writes — a silent miss turns every subsequent prime into a fresh
   * codeapi upload (massive egress at scale). Each PG `UPDATE` that matches a row also modifies it,
   * so the two counts are equal.
   */
  async function updateSkillFileCodeEnvIds(
    updates: Array<{
      skillId: Types.ObjectId | string;
      relativePath: string;
      codeEnvRef: CodeEnvRef;
    }>,
  ): Promise<{ matchedCount: number; modifiedCount: number }> {
    if (updates.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    const db = getDb();
    let matchedCount = 0;
    for (const u of updates) {
      const result = await db
        .update(skillFiles)
        .set({ codeEnvRef: u.codeEnvRef })
        .where(
          and(
            eq(skillFiles.skillId, String(u.skillId)),
            eq(skillFiles.relativePath, u.relativePath),
          ),
        );
      matchedCount += result.rowCount ?? 0;
    }
    if (matchedCount < updates.length) {
      logger.warn(
        `[updateSkillFileCodeEnvIds] Persisted ${matchedCount}/${updates.length} codeEnvRefs. Subsequent primes for unmatched files will re-upload.`,
      );
    }
    return { matchedCount, modifiedCount: matchedCount };
  }

  return {
    createSkill,
    getSkillById,
    getSkillByName,
    getAuthorSkillByName,
    listSkillsByAccess,
    listAlwaysApplySkills,
    updateSkill,
    deleteSkill,
    deleteUserSkills,
    findSkillBySourceIdentity,
    listSkillsBySource,
    listSkillFiles,
    upsertSkillFile,
    deleteSkillFile,
    getSkillFileByPath,
    updateSkillFileContent,
    updateSkillFileCodeEnvIds,
    filterExistingSkillIds: (skillIds: string[]) => filterExistingSkillIds(_mongoose, skillIds),
  };
}

export type SkillMethods = ReturnType<typeof createSkillMethods>;
