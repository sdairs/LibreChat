/**
 * Storage-agnostic result of a delete operation. Structurally identical to the
 * MongoDB driver's `DeleteResult`, but declared locally so DAL method signatures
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
