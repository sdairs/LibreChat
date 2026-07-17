/** SQLSTATE raised by Postgres on a unique-constraint violation (Mongo `code === 11000` parity). */
const UNIQUE_VIOLATION = '23505';

/**
 * Deletes `null`-valued keys from `obj` in a single pass and returns it. Ported lean docs omit
 * absent fields (Mongo `select`/`lean` parity), so `toXDoc` mappers run this last to drop columns
 * that read back as SQL `NULL`. Mutates and returns the same object (no allocation).
 */
export function stripNulls<T extends object>(obj: T): T {
  const keys = Object.keys(obj) as Array<keyof T>;
  for (let i = 0; i < keys.length; i += 1) {
    if (obj[keys[i]] === null) {
      delete obj[keys[i]];
    }
  }
  return obj;
}

/**
 * True when `err` (or any error in its `cause` chain) is a Postgres unique-constraint violation
 * (SQLSTATE `23505`). Drizzle wraps driver errors, so the chain is walked; a `Set` guards against
 * a self-referential `cause` cycle. Replaces the Mongo `code === 11000` dup-key checks.
 */
export function isUniqueViolation(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (code === UNIQUE_VIOLATION) {
      return true;
    }
    current = cause;
  }
  return false;
}
