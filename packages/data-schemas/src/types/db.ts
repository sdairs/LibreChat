/**
 * Storage-agnostic result of a delete operation. Structurally identical to the
 * database driver's delete result, but declared locally so DAL method signatures
 * do not leak the raw driver type. Mirrors the frozen client contract fields
 * (`acknowledged`, `deletedCount`).
 */
export interface DeleteResultSummary {
  acknowledged: boolean;
  deletedCount: number;
}

/**
 * Storage-agnostic count summary of a bulk-write operation. A structural subset
 * of the driver's `BulkWriteResult`, declared locally so DAL signatures do not
 * expose the raw driver type. Only the count fields are surfaced (callers never
 * read the id maps).
 */
export interface BulkWriteSummary {
  insertedCount: number;
  matchedCount: number;
  modifiedCount: number;
  deletedCount: number;
  upsertedCount: number;
}

/**
 * Storage-agnostic count summary of an update operation. Structural replacement
 * for the driver's `UpdateWriteOpResult`, declared locally so DAL signatures do
 * not leak the raw driver type.
 */
export interface UpdateResultSummary {
  acknowledged: boolean;
  matchedCount: number;
  modifiedCount: number;
  upsertedCount: number;
  upsertedId: string | null;
}

/** Sort direction accepted by list queries; translated to a drizzle `orderBy`. */
export type SortDirection = 1 | -1 | 'asc' | 'desc' | 'ascending' | 'descending';

/** Sort specification: field name → direction. */
export type SortSpec = Record<string, SortDirection>;

/**
 * Storage-agnostic query filter: field names mapped to a match value or an
 * operator object (`$in`, `$ne`, `$exists`, …), plus top-level `$or`/`$and`.
 * Structural replacement for the driver's `FilterQuery`; the method-layer
 * parsers translate it into drizzle SQL. Values are intentionally `unknown` —
 * this is an untyped external query shape the parsers narrow at runtime.
 */
export type QueryFilter<T = unknown> = Partial<Record<keyof T & string, unknown>> & {
  $or?: QueryFilter<T>[];
  $and?: QueryFilter<T>[];
  [key: string]: unknown;
};
