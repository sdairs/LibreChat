const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns true when `id` is a canonical 36-character UUID string (PG primary-key format). */
export const isUuidString = (id: string): boolean => UUID_RE.test(id);
