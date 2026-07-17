import mongoose from 'mongoose';
import { and, eq } from 'drizzle-orm';

import type { TestDb } from '../testing';

import { createTestDb, truncateAllTables, seedUser } from '../testing';
import { createPluginAuthMethods } from './pluginAuth';
import { setDbForTests } from '../db';
import { pluginAuths } from '../db/schema';

const {
  findOnePluginAuth,
  findPluginAuthsByKeys,
  updatePluginAuth,
  deletePluginAuth,
  deleteAllUserPluginAuths,
} = createPluginAuthMethods(mongoose);

let t: TestDb;
let userId: string;

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  userId = await seedUser(t.db);
});

function countRows(): Promise<{ id: string }[]> {
  return t.db.select({ id: pluginAuths.id }).from(pluginAuths);
}

describe('updatePluginAuth', () => {
  it('inserts a new entry when none exists and returns the lean doc', async () => {
    const doc = await updatePluginAuth({
      userId,
      authField: 'API_KEY',
      pluginKey: 'dalle',
      value: 'secret',
    });

    expect(doc._id).toEqual(expect.any(String));
    expect(doc.value).toBe('secret');
    expect(doc.authField).toBe('API_KEY');
    expect(doc.pluginKey).toBe('dalle');
    expect(doc.userId).toBe(userId);
    expect(doc.createdAt).toBeInstanceOf(Date);
    expect(await countRows()).toHaveLength(1);
  });

  it('updates the value in place without creating a duplicate row', async () => {
    await updatePluginAuth({ userId, authField: 'API_KEY', pluginKey: 'dalle', value: 'v1' });
    const updated = await updatePluginAuth({
      userId,
      authField: 'API_KEY',
      pluginKey: 'dalle',
      value: 'v2',
    });

    expect(updated.value).toBe('v2');
    expect(await countRows()).toHaveLength(1);
  });

  it('keeps distinct authFields under the same plugin as separate rows', async () => {
    await updatePluginAuth({ userId, authField: 'API_KEY', pluginKey: 'dalle', value: 'a' });
    await updatePluginAuth({ userId, authField: 'REGION', pluginKey: 'dalle', value: 'b' });
    expect(await countRows()).toHaveLength(2);
  });
});

describe('findOnePluginAuth', () => {
  beforeEach(async () => {
    await updatePluginAuth({ userId, authField: 'API_KEY', pluginKey: 'dalle', value: 'secret' });
  });

  it('finds by userId and authField', async () => {
    const doc = await findOnePluginAuth({ userId, authField: 'API_KEY' });
    expect(doc?.value).toBe('secret');
  });

  it('finds by userId, authField and pluginKey', async () => {
    const doc = await findOnePluginAuth({ userId, authField: 'API_KEY', pluginKey: 'dalle' });
    expect(doc?.value).toBe('secret');
  });

  it('returns null when nothing matches', async () => {
    expect(await findOnePluginAuth({ userId, authField: 'MISSING' })).toBeNull();
    expect(
      await findOnePluginAuth({ userId, authField: 'API_KEY', pluginKey: 'other' }),
    ).toBeNull();
  });
});

describe('findPluginAuthsByKeys', () => {
  beforeEach(async () => {
    await updatePluginAuth({ userId, authField: 'API_KEY', pluginKey: 'dalle', value: 'a' });
    await updatePluginAuth({ userId, authField: 'TOKEN', pluginKey: 'github', value: 'b' });
  });

  it('returns entries matching any of the plugin keys', async () => {
    const docs = await findPluginAuthsByKeys({ userId, pluginKeys: ['dalle', 'github'] });
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => d.pluginKey).sort()).toEqual(['dalle', 'github']);
  });

  it('returns an empty array when no keys are provided', async () => {
    expect(await findPluginAuthsByKeys({ userId, pluginKeys: [] })).toEqual([]);
  });
});

describe('deletePluginAuth', () => {
  beforeEach(async () => {
    await updatePluginAuth({ userId, authField: 'API_KEY', pluginKey: 'dalle', value: 'a' });
    await updatePluginAuth({ userId, authField: 'TOKEN', pluginKey: 'github', value: 'b' });
  });

  it('deletes a single entry by authField', async () => {
    const result = await deletePluginAuth({ userId, authField: 'API_KEY' });
    expect(result.deletedCount).toBe(1);
    expect(await countRows()).toHaveLength(1);
  });

  it('deletes all entries for a user when all is true', async () => {
    const result = await deletePluginAuth({ userId, all: true });
    expect(result.deletedCount).toBe(2);
    expect(await countRows()).toHaveLength(0);
  });

  it('deletes only the given plugin key when all is true with a pluginKey', async () => {
    const result = await deletePluginAuth({ userId, all: true, pluginKey: 'dalle' });
    expect(result.deletedCount).toBe(1);
    const remaining = await t.db
      .select({ pluginKey: pluginAuths.pluginKey })
      .from(pluginAuths)
      .where(and(eq(pluginAuths.userId, userId)));
    expect(remaining.map((r) => r.pluginKey)).toEqual(['github']);
  });

  it('throws when neither all nor authField is provided', async () => {
    await expect(deletePluginAuth({ userId })).rejects.toThrow(
      'authField is required when all is false',
    );
  });
});

describe('deleteAllUserPluginAuths', () => {
  it('deletes every entry for the user', async () => {
    await updatePluginAuth({ userId, authField: 'API_KEY', pluginKey: 'dalle', value: 'a' });
    await updatePluginAuth({ userId, authField: 'TOKEN', pluginKey: 'github', value: 'b' });

    const result = await deleteAllUserPluginAuths(userId);
    expect(result.deletedCount).toBe(2);
    expect(await countRows()).toHaveLength(0);
  });
});
