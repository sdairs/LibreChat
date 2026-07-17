import { promises as fs } from 'fs';

/**
 * Jest globalTeardown: stops the embedded Postgres cluster booted in globalSetup (which, with
 * `persistent: false`, deletes its data files) and removes the temporary data directory.
 */
export default async function globalTeardown(): Promise<void> {
  const state = globalThis.__LIBRECHAT_PG_TEST__;
  if (!state) {
    return;
  }
  globalThis.__LIBRECHAT_PG_TEST__ = undefined;

  await state.instance.stop();
  await fs.rm(state.databaseDir, { recursive: true, force: true });
}
