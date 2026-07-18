import { promises as fs } from 'fs';

/**
 * Jest globalTeardown: stops the embedded Postgres cluster booted in globalSetup (which, with
 * `persistent: false`, deletes its data files) and removes its temporary data directory, then
 * kills the ephemeral ClickHouse server (if this run spawned one) and removes its temp dir. A
 * reused, operator-managed ClickHouse (preset `CLICKHOUSE_TEST_URL`) leaves no state here and is
 * left running.
 */
export default async function globalTeardown(): Promise<void> {
  const ch = globalThis.__LIBRECHAT_CH_TEST__;
  if (ch) {
    globalThis.__LIBRECHAT_CH_TEST__ = undefined;
    ch.proc.kill('SIGKILL');
    await fs.rm(ch.dir, { recursive: true, force: true });
  }

  const state = globalThis.__LIBRECHAT_PG_TEST__;
  if (!state) {
    return;
  }
  globalThis.__LIBRECHAT_PG_TEST__ = undefined;

  await state.instance.stop();
  await fs.rm(state.databaseDir, { recursive: true, force: true });
}
