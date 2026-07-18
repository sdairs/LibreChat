import {
  closeDb,
  getDb as getDbImpl,
  inTransaction as inTransactionImpl,
  setDbForTests as setDbForTestsImpl,
  withTransaction as withTransactionImpl,
} from './client';
import { getInsertTenantId } from './tenant';

/**
 * Opaque, package-root alias for the drizzle client/transaction handle.
 *
 * The precise type — `NodePgDatabase<Schema> | DbTransaction` in `db/client` — is deliberately
 * NOT surfaced in the published `.d.ts`. Emitting it forces oxc to expand `typeof schema`, and the
 * drizzle table builders (`export const users = pgTable(...)`) have no explicit annotations, which
 * trips oxc's `isolatedDeclarations` dts pass (p1-handoff wrinkle 2). DAL/method code inside this
 * package imports the full `DbClient` relatively from `db/client`; package-root consumers (the JS
 * api-workspace test bridge, `PermissionService`) only need the runtime bindings, so the public
 * surface is type-erased here. Runtime behaviour is unchanged — these are the same functions.
 */
export interface DbClient {
  readonly __dbClient: 'opaque';
}

/** Opaque public alias for a `TenantDb` test handle (see {@link DbClient} for why it is erased). */
export interface DbTestHandle {
  readonly __dbTestHandle: 'opaque';
}

type PublicGetDb = () => DbClient;
type PublicWithTransaction = <T>(fn: (tx: DbClient) => Promise<T>) => Promise<T>;
type PublicInTransaction = <T>(db: DbClient, fn: (tx: DbClient) => Promise<T>) => Promise<T>;
type PublicSetDbForTests = (handle: DbTestHandle | undefined) => void;

/** Package-root {@link getDbImpl} with a drizzle-free public signature (see {@link DbClient}). */
export const getDb: PublicGetDb = getDbImpl as unknown as PublicGetDb;

/** Package-root {@link withTransactionImpl} with a drizzle-free public signature. */
export const withTransaction: PublicWithTransaction =
  withTransactionImpl as unknown as PublicWithTransaction;

/** Package-root {@link inTransactionImpl} with a drizzle-free public signature. */
export const inTransaction: PublicInTransaction =
  inTransactionImpl as unknown as PublicInTransaction;

/** Injects (or clears) the test-bridge handle with a drizzle-free public signature. */
export const setDbForTests: PublicSetDbForTests =
  setDbForTestsImpl as unknown as PublicSetDbForTests;

export { closeDb, getInsertTenantId };
