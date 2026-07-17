import type { DbClient } from '../db/client';

import { getInsertTenantId } from '../db/tenant';
import { users } from '../db/schema';
import { newId } from '../db/ids';

/** Column overrides for {@link seedUser}; every `users` insert field is optional. */
export type SeedUserOverrides = Partial<typeof users.$inferInsert>;

/**
 * Inserts a real `users` row and returns its uuid id. FKs are enforced now, so specs must seed a
 * user before inserting user-owned rows (the Mongo habit of synthetic `user_<uuid>` strings breaks
 * on `user_id uuid NOT NULL REFERENCES users`). Id and email default to fresh unique values; the
 * `tenant_id` defaults to the active context's insert tenant, so run this inside the same tenant
 * context (or none) as the rows it will own. Pass through the wrapped `db` handle.
 */
export async function seedUser(db: DbClient, overrides: SeedUserOverrides = {}): Promise<string> {
  const id = overrides.id ?? newId();
  const email = overrides.email ?? `seed-${id}@test.local`;
  await db.insert(users).values({
    ...overrides,
    id,
    email,
    tenantId: overrides.tenantId ?? getInsertTenantId(),
  });
  return id;
}
