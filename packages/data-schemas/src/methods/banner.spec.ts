import mongoose from 'mongoose';

import type { TestDb } from '../testing';
import type { IUser } from '~/types';

import { createTestDb, truncateAllTables } from '../testing';
import { setDbForTests, getInsertTenantId } from '../db';
import { createBannerMethods } from './banner';
import { banners } from '../db/schema';

const { getBanner } = createBannerMethods(mongoose);

const user = { id: 'someone' } as unknown as IUser;

const HOUR = 60 * 60 * 1000;

let t: TestDb;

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
});

async function insertBanner(overrides: Partial<typeof banners.$inferInsert> = {}): Promise<void> {
  await t.db.insert(banners).values({
    bannerId: 'b1',
    message: 'hello',
    displayFrom: new Date(Date.now() - HOUR),
    displayTo: new Date(Date.now() + HOUR),
    type: 'banner',
    isPublic: true,
    persistable: false,
    tenantId: getInsertTenantId(),
    ...overrides,
  });
}

describe('getBanner', () => {
  it('returns an active public banner even without a user', async () => {
    await insertBanner({ isPublic: true });
    const banner = await getBanner(null);
    expect(banner).not.toBeNull();
    expect(banner?.bannerId).toBe('b1');
    expect(banner?.message).toBe('hello');
    expect(banner?._id).toEqual(expect.any(String));
  });

  it('returns null for a private banner when no user is present', async () => {
    await insertBanner({ isPublic: false });
    expect(await getBanner(null)).toBeNull();
    expect(await getBanner()).toBeNull();
  });

  it('returns a private banner when a user is present', async () => {
    await insertBanner({ isPublic: false });
    const banner = await getBanner(user);
    expect(banner).not.toBeNull();
    expect(banner?.isPublic).toBe(false);
  });

  it('ignores a banner whose display window has not started', async () => {
    await insertBanner({ displayFrom: new Date(Date.now() + HOUR) });
    expect(await getBanner(user)).toBeNull();
  });

  it('ignores a banner whose display window has ended', async () => {
    await insertBanner({ displayTo: new Date(Date.now() - HOUR) });
    expect(await getBanner(user)).toBeNull();
  });

  it('returns an open-ended banner (null displayTo)', async () => {
    await insertBanner({ displayTo: null });
    const banner = await getBanner(user);
    expect(banner).not.toBeNull();
    expect(banner).not.toHaveProperty('displayTo');
  });

  it('never returns a non-banner (popup) type', async () => {
    await insertBanner({ type: 'popup' });
    expect(await getBanner(user)).toBeNull();
  });

  it('preserves Date objects (no ISO-string coercion)', async () => {
    await insertBanner();
    const banner = await getBanner(user);
    expect(banner?.displayFrom).toBeInstanceOf(Date);
    expect(banner?.displayTo).toBeInstanceOf(Date);
  });
});
