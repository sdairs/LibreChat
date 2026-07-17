import mongoose from 'mongoose';
import { and, eq } from 'drizzle-orm';

import type { TestDb } from '~/testing';
import type { IPreset, PresetMethods } from './preset';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { newId, setDbForTests } from '~/db';
import { createPresetMethods } from './preset';
import { presets } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let methods: PresetMethods;

/** Reads the raw preset row for a `(user, presetId)` pair, or `undefined`. */
async function getRow(
  user: string,
  presetId: string,
): Promise<typeof presets.$inferSelect | undefined> {
  const [row] = await t.db
    .select()
    .from(presets)
    .where(and(eq(presets.userId, user), eq(presets.presetId, presetId)))
    .limit(1);
  return row;
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createPresetMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('savePreset / getPreset', () => {
  test('inserts a new preset and reads it back with a string _id and user ref', async () => {
    const user = await seedUser(t.db);
    const presetId = newId();

    const saved = await methods.savePreset(user, { presetId, title: 'My Preset' });

    expect(saved).not.toHaveProperty('message');
    const savedDoc = saved as IPreset;
    expect(savedDoc.presetId).toBe(presetId);
    expect(savedDoc.user).toBe(user);
    expect(savedDoc.title).toBe('My Preset');
    expect(typeof savedDoc._id).toBe('string');

    const fetched = (await methods.getPreset(user, presetId)) as IPreset;
    expect(fetched.presetId).toBe(presetId);
    expect(fetched.title).toBe('My Preset');
  });

  test('round-trips settings-bag fields at the top level (settings split parity)', async () => {
    const user = await seedUser(t.db);
    const presetId = newId();

    await methods.savePreset(user, {
      presetId,
      title: 'Configured',
      endpoint: 'openAI',
      model: 'gpt-4',
      temperature: 0.5,
      promptPrefix: 'be terse',
      top_p: 0.9,
    });

    const doc = (await methods.getPreset(user, presetId)) as IPreset;
    expect(doc.endpoint).toBe('openAI');
    expect(doc.model).toBe('gpt-4');
    expect(doc.temperature).toBe(0.5);
    expect(doc.promptPrefix).toBe('be terse');
    expect(doc.top_p).toBe(0.9);
  });

  test('normalizes tools to plugin-key strings', async () => {
    const user = await seedUser(t.db);
    const presetId = newId();

    const saved = (await methods.savePreset(user, {
      presetId,
      tools: [{ pluginKey: 'calculator' }, 'web-search'],
    })) as IPreset;

    expect(saved.tools).toEqual(['calculator', 'web-search']);
  });

  test('merges settings across successive saves (does not clobber prior keys)', async () => {
    const user = await seedUser(t.db);
    const presetId = newId();

    await methods.savePreset(user, { presetId, temperature: 0.2 });
    await methods.savePreset(user, { presetId, top_p: 0.8 });

    const doc = (await methods.getPreset(user, presetId)) as IPreset;
    expect(doc.temperature).toBe(0.2);
    expect(doc.top_p).toBe(0.8);
  });

  test('getPreset returns null when the preset does not exist', async () => {
    const user = await seedUser(t.db);
    expect(await methods.getPreset(user, newId())).toBeNull();
  });
});

describe('default preset handling', () => {
  test('promoting a new default unsets the previous default for the same user', async () => {
    const user = await seedUser(t.db);
    const first = newId();
    const second = newId();

    await methods.savePreset(user, { presetId: first, defaultPreset: true });
    let firstRow = await getRow(user, first);
    expect(firstRow?.defaultPreset).toBe(true);
    expect(firstRow?.order).toBe(0);

    await methods.savePreset(user, { presetId: second, defaultPreset: true });

    firstRow = await getRow(user, first);
    const secondRow = await getRow(user, second);
    expect(firstRow?.defaultPreset).toBeNull();
    expect(firstRow?.order).toBeNull();
    expect(secondRow?.defaultPreset).toBe(true);
    expect(secondRow?.order).toBe(0);
  });

  test('defaultPreset:false clears default and order on the target preset', async () => {
    const user = await seedUser(t.db);
    const presetId = newId();

    await methods.savePreset(user, { presetId, defaultPreset: true });
    await methods.savePreset(user, { presetId, defaultPreset: false });

    const row = await getRow(user, presetId);
    expect(row?.defaultPreset).toBeNull();
    expect(row?.order).toBeNull();
  });
});

describe('cross-user conflict guard', () => {
  test('user B cannot overwrite user A preset sharing the same presetId', async () => {
    const userA = await seedUser(t.db);
    const userB = await seedUser(t.db);
    const presetId = newId();

    await methods.savePreset(userA, { presetId, title: 'A owns this' });

    const result = await methods.savePreset(userB, { presetId, title: 'B tries to steal' });
    expect(result).toEqual({ message: 'Error saving preset' });

    const aRow = await getRow(userA, presetId);
    expect(aRow?.title).toBe('A owns this');
    expect(aRow?.userId).toBe(userA);

    const bRow = await getRow(userB, presetId);
    expect(bRow).toBeUndefined();
  });
});

describe('getPresets', () => {
  test('sorts by order (nulls last) then updatedAt desc', async () => {
    const user = await seedUser(t.db);
    const ordered = newId();
    const noOrderOld = newId();
    const noOrderNew = newId();

    await methods.savePreset(user, { presetId: noOrderOld, title: 'old' });
    await methods.savePreset(user, { presetId: noOrderNew, title: 'new' });
    // Force an explicit order on one preset so it sorts ahead of the null-order rows.
    await t.db
      .update(presets)
      .set({ order: 1 })
      .where(and(eq(presets.userId, user), eq(presets.presetId, noOrderOld)));

    await methods.savePreset(user, { presetId: ordered, defaultPreset: true }); // order 0

    const list = (await methods.getPresets(user)) as IPreset[];
    expect(list.map((p) => p.presetId)).toEqual([ordered, noOrderOld, noOrderNew]);
  });

  test('only returns the requesting user presets', async () => {
    const userA = await seedUser(t.db);
    const userB = await seedUser(t.db);
    await methods.savePreset(userA, { presetId: newId() });
    await methods.savePreset(userB, { presetId: newId() });

    const list = (await methods.getPresets(userA)) as IPreset[];
    expect(list).toHaveLength(1);
    expect(list[0].user).toBe(userA);
  });
});

describe('deletePresets', () => {
  test('deletes a single preset by presetId', async () => {
    const user = await seedUser(t.db);
    const keep = newId();
    const drop = newId();
    await methods.savePreset(user, { presetId: keep });
    await methods.savePreset(user, { presetId: drop });

    const result = await methods.deletePresets(user, { presetId: drop });
    expect(result).toEqual({ acknowledged: true, deletedCount: 1 });
    expect(await methods.getPreset(user, drop)).toBeNull();
    expect(await methods.getPreset(user, keep)).not.toBeNull();
  });

  test('deletes all presets for a user when no filter is given', async () => {
    const user = await seedUser(t.db);
    await methods.savePreset(user, { presetId: newId() });
    await methods.savePreset(user, { presetId: newId() });

    const result = await methods.deletePresets(user);
    expect(result.deletedCount).toBe(2);
    expect(await methods.getPresets(user)).toEqual([]);
  });
});
