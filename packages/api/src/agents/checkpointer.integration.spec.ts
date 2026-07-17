import { randomUUID } from 'node:crypto';
import { emptyCheckpoint, ERROR, INTERRUPT } from '@langchain/langgraph-checkpoint';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { createTestDb } from '@librechat/data-schemas/testing';
import type { LazyPostgresSaver } from './checkpointer';
import {
  getAgentCheckpointer,
  deleteAgentCheckpoint,
  deleteAgentCheckpoints,
  LANGGRAPH_SCHEMA,
  __resetCheckpointerForTests,
  __setCheckpointerConnectionForTests,
} from './checkpointer';

/**
 * Integration tests for the durable Postgres checkpointer seam (data-stack P3), against a real
 * embedded-postgres cluster (the shared PG jest harness — p2-schema §7). Proves the part that
 * matters for correctness: that a checkpoint written for a thread can be read back, that the
 * lazy saver persists only resumable checkpoints, that pruning is thread-scoped, and — the P3
 * runtime smoke — that a paused HITL run resumes across a full saver restart (fresh
 * process-level state), which only works if the checkpoint truly lives in Postgres.
 *
 * The library-managed tables live in the dedicated `langgraph` schema; `setup()` runs as the
 * migration role and grants the app role, so steady-state ops run least-privileged (mirrors
 * production). This suite is excluded from the default `test` script and runs via
 * `test:agents-integration` (`--runInBand`).
 */

// `type: 'mongo'` is the historical config value that selects the durable (now Postgres) saver.
const DURABLE_CFG = { type: 'mongo' as const, ttl: 3600 };

/** Fixed local-dev credentials seeded by the harness bootstrap (mirrors testing/db.ts). */
const APP_ROLE = 'librechat_app';
const APP_PASSWORD = 'librechat_app';

let t: Awaited<ReturnType<typeof createTestDb>>;

/** Build the app-role and migration-role (superuser) connection strings for a test database. */
function connectionsFor(dbName: string) {
  const admin = new URL(process.env.PG_TEST_URL as string);
  const { hostname: host, port } = admin;
  return {
    appConnectionString: `postgres://${APP_ROLE}:${APP_PASSWORD}@${host}:${port}/${dbName}`,
    migrateConnectionString: `postgres://${admin.username}:${admin.password}@${host}:${port}/${dbName}`,
  };
}

/** Count rows in a langgraph table for a thread, via the (granted) raw app pool. */
async function countRows(table: string, threadId: string): Promise<number> {
  const { rows } = await t.rawPool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM "${LANGGRAPH_SCHEMA}".${table} WHERE thread_id = $1`,
    [threadId],
  );
  return rows[0].n;
}

const newThread = (): string => `convo-${randomUUID()}`;

/** Minimal LangGraph put() args for an empty checkpoint under a thread. */
function putArgs(threadId: string) {
  const config = { configurable: { thread_id: threadId, checkpoint_ns: '' } };
  const metadata = { source: 'input' as const, step: -1, writes: null, parents: {} };
  return { config, checkpoint: emptyCheckpoint(), metadata };
}

const readConfig = (threadId: string) => ({
  configurable: { thread_id: threadId, checkpoint_ns: '' },
});

/**
 * Persist a checkpoint the way LangGraph does on a PAUSE: an interrupt `putWrites` on the
 * `INTERRUPT` channel for the checkpoint id, then `put` of that checkpoint. The lazy saver
 * persists only checkpoints seeded this way (a bare `put` is a clean exit → discarded).
 */
async function seedInterruptCheckpoint(saver: LazyPostgresSaver, threadId: string) {
  const { config, checkpoint, metadata } = putArgs(threadId);
  await saver.putWrites(
    { configurable: { thread_id: threadId, checkpoint_ns: '', checkpoint_id: checkpoint.id } },
    [[INTERRUPT, 'approve?']],
    'task-1',
  );
  await saver.put(config, checkpoint, metadata, {});
  return checkpoint;
}

beforeAll(async () => {
  t = await createTestDb();
  __setCheckpointerConnectionForTests(connectionsFor(t.name));
}, 60000);

afterAll(async () => {
  await __resetCheckpointerForTests();
  __setCheckpointerConnectionForTests(undefined);
  await t.drop();
});

describe('checkpointer (embedded-postgres integration)', () => {
  it('builds a real PostgresSaver in the langgraph schema when Postgres is configured', async () => {
    const saver = await getAgentCheckpointer(DURABLE_CFG);
    expect(saver).toBeDefined();
    // setup() created the library tables in the dedicated `langgraph` schema.
    const { rows } = await t.rawPool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`,
      [LANGGRAPH_SCHEMA],
    );
    expect(rows.map((r: { tablename: string }) => r.tablename)).toEqual([
      'checkpoint_blobs',
      'checkpoint_migrations',
      'checkpoint_writes',
      'checkpoints',
    ]);
  });

  it('returns undefined for the memory type (SDK MemorySaver fallback) even when configured', async () => {
    expect(await getAgentCheckpointer({ type: 'memory' })).toBeUndefined();
  });

  it('memoizes one saver per resolved connection', async () => {
    const a = await getAgentCheckpointer(DURABLE_CFG);
    const b = await getAgentCheckpointer(DURABLE_CFG);
    expect(a).toBe(b);
  });

  it('deleteAgentCheckpoint prunes a thread’s persisted checkpoint', async () => {
    const saver = await getAgentCheckpointer(DURABLE_CFG);
    expect(saver).toBeDefined();

    const threadId = newThread();
    await seedInterruptCheckpoint(saver!, threadId);

    // The checkpoint is durably readable before pruning…
    expect(await saver!.getTuple(readConfig(threadId))).toBeDefined();

    await deleteAgentCheckpoint(threadId, DURABLE_CFG);

    // …and gone after (so turn N+1 on the same conversationId can't rehydrate it).
    expect(await saver!.getTuple(readConfig(threadId))).toBeUndefined();
  });

  it('prunes only the targeted thread, leaving other conversations intact', async () => {
    const saver = await getAgentCheckpointer(DURABLE_CFG);
    const threadA = newThread();
    const threadB = newThread();

    await seedInterruptCheckpoint(saver!, threadA);
    await seedInterruptCheckpoint(saver!, threadB);

    await deleteAgentCheckpoint(threadA, DURABLE_CFG);

    expect(await saver!.getTuple(readConfig(threadA))).toBeUndefined();
    expect(await saver!.getTuple(readConfig(threadB))).toBeDefined();
  });

  it('deleteAgentCheckpoint is a no-op for an undefined threadId', async () => {
    await expect(deleteAgentCheckpoint(undefined, DURABLE_CFG)).resolves.toBeUndefined();
  });

  it('deleteAgentCheckpoints bulk-prunes exactly the given threads (checkpoints AND writes)', async () => {
    // The bulk path behind conversation deletion / delete-all / account deletion:
    // one `= ANY($1)` DELETE per table instead of a deleteThread round-trip per thread.
    const saver = await getAgentCheckpointer(DURABLE_CFG);
    const threadA = newThread();
    const threadB = newThread();
    const threadC = newThread();

    await seedInterruptCheckpoint(saver!, threadA);
    await seedInterruptCheckpoint(saver!, threadB);
    await seedInterruptCheckpoint(saver!, threadC);

    // Falsy entries are skipped rather than widening the delete.
    await deleteAgentCheckpoints([threadA, undefined, threadB, null], DURABLE_CFG);

    expect(await saver!.getTuple(readConfig(threadA))).toBeUndefined();
    expect(await saver!.getTuple(readConfig(threadB))).toBeUndefined();
    expect(await saver!.getTuple(readConfig(threadC))).toBeDefined();

    expect(await countRows('checkpoints', threadA)).toBe(0);
    expect(await countRows('checkpoint_writes', threadA)).toBe(0);
    expect(await countRows('checkpoints', threadB)).toBe(0);
    expect(await countRows('checkpoint_writes', threadB)).toBe(0);
    // The untouched thread keeps its interrupt write row.
    expect(await countRows('checkpoint_writes', threadC)).toBe(1);
  });

  it('deleteAgentCheckpoints is a no-op for an empty or all-falsy list', async () => {
    await expect(deleteAgentCheckpoints([], DURABLE_CFG)).resolves.toBeUndefined();
    await expect(deleteAgentCheckpoints([undefined, null], DURABLE_CFG)).resolves.toBeUndefined();
    await expect(deleteAgentCheckpoints(undefined, DURABLE_CFG)).resolves.toBeUndefined();
  });
});

describe('LazyPostgresSaver (lazy persistence — embedded-postgres)', () => {
  it('does NOT persist a clean-exit checkpoint (a bare put with no pending writes)', async () => {
    const saver = await getAgentCheckpointer(DURABLE_CFG);
    const threadId = newThread();
    const { config, checkpoint, metadata } = putArgs(threadId);

    // A non-paused run's exit put — no preceding putWrites.
    await saver!.put(config, checkpoint, metadata, {});

    expect(await saver!.getTuple(readConfig(threadId))).toBeUndefined();
    expect(await countRows('checkpoints', threadId)).toBe(0);
  });

  it('persists a checkpoint anchored by a NON-interrupt write (delta-channel safety)', async () => {
    // A delta-channel graph can putWrites on a checkpoint that an interrupt checkpoint then
    // depends on — even without the __interrupt__ marker. A write on a real (non-`__`-prefixed)
    // channel must anchor its checkpoint so resume can walk the chain.
    const saver = await getAgentCheckpointer(DURABLE_CFG);
    const threadId = newThread();
    const { config, checkpoint, metadata } = putArgs(threadId);
    await saver!.putWrites(
      { configurable: { thread_id: threadId, checkpoint_ns: '', checkpoint_id: checkpoint.id } },
      [['some_delta_channel', { msgs: ['delta'] }]],
      'task-1',
    );
    await saver!.put(config, checkpoint, metadata, {});

    expect(await saver!.getTuple(readConfig(threadId))).toBeDefined();
  });

  it('does NOT persist an error-only checkpoint OR its write row (failed non-paused turn — no leak)', async () => {
    // A turn that throws before any pause records a pending write on the `__error__`
    // bookkeeping channel, then a `put`. That checkpoint is never HITL-resumable, so the lazy
    // saver must leave NOTHING durable: the bookkeeping batch is PARKED (not forwarded) until
    // the checkpoint's fate is known, and the discarding `put` drops both — no dead checkpoint,
    // no orphan row in the writes table.
    const saver = await getAgentCheckpointer(DURABLE_CFG);
    const threadId = newThread();
    const { config, checkpoint, metadata } = putArgs(threadId);
    await saver!.putWrites(
      { configurable: { thread_id: threadId, checkpoint_ns: '', checkpoint_id: checkpoint.id } },
      [[ERROR, 'boom']], // '__error__' — bookkeeping channel, not resumable
      'task-1',
    );
    await saver!.put(config, checkpoint, metadata, {});

    expect(await saver!.getTuple(readConfig(threadId))).toBeUndefined();
    expect(await countRows('checkpoints', threadId)).toBe(0);
    expect(await countRows('checkpoint_writes', threadId)).toBe(0);
  });

  it('preserves bookkeeping writes on a RETAINED checkpoint, in either arrival order', async () => {
    // When one Send-sibling interrupts, siblings that completed without state updates are
    // recorded as `__no_writes__` pending writes on the SAME retained checkpoint. Those markers
    // must persist — dropping them makes LangGraph re-execute the completed siblings on resume
    // (duplicated side effects). The saver parks bookkeeping batches until the checkpoint is
    // anchored, so both orders must end durable.
    const NO_WRITES = '__no_writes__'; // langgraph constants.NO_WRITES (runner marker)
    const saver = await getAgentCheckpointer(DURABLE_CFG);

    const runOrder = async (bookkeepingFirst: boolean) => {
      const threadId = newThread();
      const { config, checkpoint, metadata } = putArgs(threadId);
      const writeCfg = {
        configurable: { thread_id: threadId, checkpoint_ns: '', checkpoint_id: checkpoint.id },
      };
      const bookkeeping = () => saver!.putWrites(writeCfg, [[NO_WRITES, null]], 'task-sibling');
      const anchor = () => saver!.putWrites(writeCfg, [[INTERRUPT, 'approve?']], 'task-gate');
      if (bookkeepingFirst) {
        await bookkeeping();
        await anchor();
      } else {
        await anchor();
        await bookkeeping();
      }
      await saver!.put(config, checkpoint, metadata, {});

      const tuple = await saver!.getTuple(readConfig(threadId));
      expect(tuple).toBeDefined();
      const channels = (tuple?.pendingWrites ?? []).map((w) => w[1]);
      expect(channels).toContain(INTERRUPT);
      expect(channels).toContain(NO_WRITES);
    };

    await runOrder(true); // parked, then flushed by the anchoring batch
    await runOrder(false); // forwarded directly (checkpoint already anchored)
  });

  it('un-anchors a checkpoint whose putWrites failed (no phantom pause persisted)', async () => {
    // A transient Postgres failure while writing the interrupt batch must not leave a persisted
    // checkpoint with MISSING pending writes: LangGraph dispatches the matching `put`
    // concurrently with `putWrites`, so the failed batch's anchor is removed on rejection and
    // that `put` discards the checkpoint instead of saving a phantom pause.
    const saver = await getAgentCheckpointer(DURABLE_CFG);
    const threadId = newThread();
    const { config, checkpoint, metadata } = putArgs(threadId);

    const spy = jest
      .spyOn(PostgresSaver.prototype, 'putWrites')
      .mockRejectedValueOnce(new Error('transient postgres failure'));
    try {
      await expect(
        saver!.putWrites(
          {
            configurable: { thread_id: threadId, checkpoint_ns: '', checkpoint_id: checkpoint.id },
          },
          [[INTERRUPT, 'approve?']],
          'task-1',
        ),
      ).rejects.toThrow('transient postgres failure');
    } finally {
      spy.mockRestore();
    }

    // The `put` LangGraph issues for that checkpoint finds no anchor → discarded.
    await saver!.put(config, checkpoint, metadata, {});

    expect(await saver!.getTuple(readConfig(threadId))).toBeUndefined();
    expect(await countRows('checkpoints', threadId)).toBe(0);
  });

  it('persists an interrupt checkpoint and carries its __interrupt__ pending write', async () => {
    const saver = await getAgentCheckpointer(DURABLE_CFG);
    const threadId = newThread();
    await seedInterruptCheckpoint(saver!, threadId);

    const tuple = await saver!.getTuple(readConfig(threadId));
    expect(tuple).toBeDefined();
    // pendingWrites entries are [taskId, channel, value]; the interrupt is on INTERRUPT.
    expect((tuple?.pendingWrites ?? []).some((w) => w[1] === INTERRUPT)).toBe(true);
  });

  it('end-to-end: a real graph writes nothing on a clean run, a checkpoint on interrupt', async () => {
    const { StateGraph, START, END, interrupt, Annotation } = await import('@langchain/langgraph');
    const saver = await getAgentCheckpointer(DURABLE_CFG);

    const State = Annotation.Root({ x: Annotation });
    const build = (withInterrupt: boolean) =>
      new StateGraph(State)
        .addNode('a', () => {
          if (withInterrupt) {
            interrupt('approve?');
          }
          return { x: 'done' };
        })
        .addEdge(START, 'a')
        .addEdge('a', END)
        // version skew between checkpoint-postgres's BaseCheckpointSaver and langgraph's.
        .compile({ checkpointer: saver as never });

    // Clean run → nothing persisted.
    const tClean = newThread();
    await build(false).invoke(
      { x: 'start' },
      { configurable: { thread_id: tClean }, durability: 'exit' },
    );
    expect(await countRows('checkpoints', tClean)).toBe(0);

    // Interrupt run → a checkpoint is persisted and the graph reports a pending pause.
    const tPause = newThread();
    const pauseGraph = build(true);
    await pauseGraph.invoke(
      { x: 'start' },
      { configurable: { thread_id: tPause }, durability: 'exit' },
    );
    expect(await countRows('checkpoints', tPause)).toBeGreaterThan(0);
    const state = await pauseGraph.getState({ configurable: { thread_id: tPause } });
    expect(state.next.length).toBeGreaterThan(0); // the interrupted node is still pending → resumable
  });

  it('end-to-end: a real graph that THROWS before pausing persists no checkpoint', async () => {
    // A failed non-paused turn records an `__error__` pending write + a put. The lazy saver
    // must discard it so a conversation that errors (and is never retried) leaves nothing
    // durable behind.
    const { StateGraph, START, END, Annotation } = await import('@langchain/langgraph');
    const saver = await getAgentCheckpointer(DURABLE_CFG);

    const State = Annotation.Root({ x: Annotation });
    const boomGraph = new StateGraph(State)
      .addNode('a', () => {
        throw new Error('boom');
      })
      .addEdge(START, 'a')
      .addEdge('a', END)
      .compile({ checkpointer: saver as never });

    const tErr = newThread();
    await expect(
      boomGraph.invoke({ x: 'start' }, { configurable: { thread_id: tErr }, durability: 'exit' }),
    ).rejects.toThrow('boom');

    // Nothing durable: neither the checkpoint nor an orphan row in the writes table.
    expect(await countRows('checkpoints', tErr)).toBe(0);
    expect(await countRows('checkpoint_writes', tErr)).toBe(0);
  });

  it('end-to-end: an interrupt persists, then resumes to completion with the approval value', async () => {
    // The `__interrupt__` write must still be forwarded (it is resumable) so a paused run
    // rehydrates and the resume value flows in. Mirrors the real HITL round-trip across a fresh
    // `invoke` on the same thread_id.
    const { StateGraph, START, END, interrupt, Annotation, Command } = await import(
      '@langchain/langgraph'
    );
    const saver = await getAgentCheckpointer(DURABLE_CFG);

    const State = Annotation.Root({ approved: Annotation });
    const graph = new StateGraph(State)
      .addNode('gate', () => ({ approved: interrupt('approve?') }))
      .addNode('done', () => ({}))
      .addEdge(START, 'gate')
      .addEdge('gate', 'done')
      .addEdge('done', END)
      .compile({ checkpointer: saver as never });

    const thread = newThread();
    const cfg = { configurable: { thread_id: thread }, durability: 'exit' as const };

    // Pause at the interrupt.
    await graph.invoke({ approved: null }, cfg);
    const paused = await graph.getState(cfg);
    expect(paused.next.length).toBeGreaterThan(0);

    // Resume with the approval — the paused run rehydrates from the durable interrupt checkpoint.
    const out = await graph.invoke(new Command({ resume: 'YES' }), cfg);
    expect(out.approved).toBe('YES');
  });

  it('end-to-end: completed Send-siblings are NOT re-executed after a pause (no duplicate side effects)', async () => {
    // A Send fan-out where 'b' pauses for approval while 'a'/'c' complete with side effects but
    // NO state writes (→ `__no_writes__` markers on the retained checkpoint). On resume —
    // through a REBUILT graph, as resume.js rebuilds the Run — the completed siblings must not
    // run again. Without the buffering the dropped markers make LangGraph re-execute both.
    const { StateGraph, START, END, interrupt, Annotation, Send, Command } = await import(
      '@langchain/langgraph'
    );
    const saver = await getAgentCheckpointer(DURABLE_CFG);

    const effects: Record<string, number> = {};
    const State = Annotation.Root({
      items: Annotation({ reducer: (a: string[], b: string[]) => (a ?? []).concat(b ?? []) }),
      results: Annotation({ reducer: (a: string[], b: string[]) => (a ?? []).concat(b ?? []) }),
    });
    const build = () =>
      new StateGraph(State)
        .addNode('fan', () => ({}))
        .addNode('work', (s: { item?: string }) => {
          if (s.item === 'b') {
            return { results: [`b:${interrupt('approve b?')}`] };
          }
          effects[s.item!] = (effects[s.item!] ?? 0) + 1; // side effect, no state update
          return {}; // no channel writes → langgraph records a `__no_writes__` marker
        })
        .addConditionalEdges(
          'fan',
          (s) => s.items.map((i: string) => new Send('work', { item: i })),
          ['work'],
        )
        .addEdge(START, 'fan')
        .addEdge('work', END)
        .compile({ checkpointer: saver as never });

    const thread = newThread();
    const cfg = { configurable: { thread_id: thread }, durability: 'exit' as const };

    await build().invoke({ items: ['a', 'b', 'c'], results: [] }, cfg); // pauses on 'b'
    expect(effects).toEqual({ a: 1, c: 1 });

    // Resume on a REBUILT graph sharing the durable saver (mirrors resume.js).
    const out = await build().invoke(new Command({ resume: 'YES' }), cfg);
    expect(out.results).toEqual(['b:YES']);
    expect(effects).toEqual({ a: 1, c: 1 }); // siblings did NOT re-execute
  });
});

describe('checkpointer restart smoke (P3 runtime requirement)', () => {
  it('resumes a paused HITL run across a full saver restart (fresh process-level state)', async () => {
    // The plan's required runtime proof: start a HITL run, kill/recreate the saver so ALL
    // in-process state is gone (new pg Pool, new PostgresSaver instance, empty anchor maps),
    // then resume — which can only succeed if the checkpoint is durable in Postgres.
    const { StateGraph, START, END, interrupt, Annotation, Command } = await import(
      '@langchain/langgraph'
    );

    const State = Annotation.Root({ approved: Annotation });
    const build = (saver: LazyPostgresSaver) =>
      new StateGraph(State)
        .addNode('gate', () => ({ approved: interrupt('approve?') }))
        .addNode('done', () => ({}))
        .addEdge(START, 'gate')
        .addEdge('gate', 'done')
        .addEdge('done', END)
        .compile({ checkpointer: saver as never });

    const thread = newThread();
    const cfg = { configurable: { thread_id: thread }, durability: 'exit' as const };

    // --- Turn 1: pause at the interrupt, persisting a durable checkpoint. ---
    const saverBefore = await getAgentCheckpointer(DURABLE_CFG);
    await build(saverBefore!).invoke({ approved: null }, cfg);
    expect(await countRows('checkpoints', thread)).toBeGreaterThan(0);

    // --- "Restart": drop every in-process handle and rebuild from Postgres. ---
    await __resetCheckpointerForTests();
    const saverAfter = await getAgentCheckpointer(DURABLE_CFG);
    expect(saverAfter).toBeDefined();
    expect(saverAfter).not.toBe(saverBefore); // a genuinely new instance/pool

    // --- Turn 2: resume on the restarted saver — state comes only from the PG checkpoint. ---
    const out = await build(saverAfter!).invoke(new Command({ resume: 'YES' }), cfg);
    expect(out.approved).toBe('YES');
  });
});
