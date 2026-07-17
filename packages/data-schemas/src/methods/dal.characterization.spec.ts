/**
 * Characterization tests for the hottest DAL methods (plans/datastack.md §7 P0).
 *
 * These lock in the *current* observable behavior of the public DAL surface so the
 * upcoming Postgres port (P2) has an executable contract to satisfy. They exercise
 * ONLY methods returned by `createMethods` — never mongoose models, never Mongo
 * query internals, and they treat every id as an opaque string (no ObjectId
 * semantics beyond "some methods require a 24-hex-char id", which is captured as
 * current behavior, not relied upon structurally).
 *
 * Where behavior is surprising or looks buggy it is asserted AS-IS with a comment;
 * the port must reproduce it (or a follow-up must consciously change it).
 */
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AllMethods } from './index';
import type { TestDb } from '~/testing';
import { matchModelName, findMatchingPattern } from './test-helpers';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { setDbForTests, getDb } from '~/db';
import { createMethods } from './index';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A fresh, unique conversation-facing user id (message/conversation `user` is a String). */
const userId = () => `user_${uuidv4()}`;

/** A fresh 24-hex-char id. The still-Mongo domains (memory, toolCalls, favorites) require
 *  ObjectId-valid ids; this captures that requirement without importing ObjectId. */
let hexCounter = 0;
const hexId = () => {
  const base = (Date.now().toString(16) + (hexCounter++).toString(16)).padStart(24, '0');
  return base.slice(-24);
};

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let dal: AllMethods;
/** PG harness backing the ported domains (tokens, sessions, balances, transactions/spendTokens). */
let t: TestDb;

/** Seeds a real (FK-satisfying) `users` row for the PG-backed domains and returns its uuid id. */
const seedPgUser = () => seedUser(getDb());

beforeAll(async () => {
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
  mongoServer = await MongoMemoryServer.create();
  const models = createModels(mongoose);
  Object.assign(mongoose.models, models);
  dal = createMethods(mongoose, { matchModelName, findMatchingPattern });
  await mongoose.connect(mongoServer.getUri());
  t = await createTestDb();
  setDbForTests(t.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('DAL characterization — messages', () => {
  it('saveMessage upserts idempotently on (messageId, user)', async () => {
    const user = userId();
    const conversationId = uuidv4();
    const messageId = uuidv4();

    const first = await dal.saveMessage({ userId: user }, { messageId, conversationId, text: 'v1' });
    const second = await dal.saveMessage(
      { userId: user },
      { messageId, conversationId, text: 'v2' },
    );

    expect(first?.messageId).toBe(messageId);
    expect(second?.messageId).toBe(messageId);
    expect(second?.text).toBe('v2');

    // A double-save of the same messageId collapses to a single stored message.
    const stored = await dal.getMessages({ conversationId });
    expect(stored).toHaveLength(1);
    expect(stored[0].text).toBe('v2');
  });

  it('saveMessage returns undefined (and does not persist) for a non-UUID conversationId', async () => {
    const user = userId();
    const result = await dal.saveMessage(
      { userId: user },
      { messageId: uuidv4(), conversationId: 'not-a-uuid', text: 'nope' },
    );
    expect(result).toBeUndefined();
    expect(await dal.getMessages({ user })).toHaveLength(0);
  });

  it('saveMessage throws for an unauthenticated (empty) user', async () => {
    await expect(
      dal.saveMessage({ userId: '' }, { messageId: uuidv4(), conversationId: uuidv4() }),
    ).rejects.toThrow('User not authenticated');
  });

  it('recordMessage upserts by (user, messageId) WITHOUT UUID validation', async () => {
    const user = userId();
    // conversationId is NOT a UUID here; recordMessage still records it.
    const recorded = await dal.recordMessage({
      user,
      messageId: 'plain-message-id',
      conversationId: 'plain-convo-id',
      text: 'recorded',
    });
    expect(recorded?.messageId).toBe('plain-message-id');

    const again = await dal.recordMessage({
      user,
      messageId: 'plain-message-id',
      conversationId: 'plain-convo-id',
      text: 'recorded-again',
    });
    expect(again?.text).toBe('recorded-again');

    const found = await dal.getMessage({ user, messageId: 'plain-message-id' });
    expect(found?.text).toBe('recorded-again');
  });

  it('updateMessage returns a sanitized subset and enforces (messageId, user) ownership', async () => {
    const owner = userId();
    const conversationId = uuidv4();
    const messageId = uuidv4();
    await dal.saveMessage({ userId: owner }, { messageId, conversationId, text: 'orig' });

    const updated = await dal.updateMessage(owner, { messageId, text: 'edited' });
    // updateMessage returns ONLY a fixed sanitized field set, not the whole document.
    expect(updated).toEqual(
      expect.objectContaining({ messageId, conversationId, text: 'edited' }),
    );
    expect(updated).not.toHaveProperty('user');
    expect(updated).not.toHaveProperty('_id');

    await expect(
      dal.updateMessage('attacker', { messageId, text: 'hijack' }),
    ).rejects.toThrow('Message not found or user not authorized.');
  });

  it('getMessages defaults to ascending createdAt order', async () => {
    const user = userId();
    const conversationId = uuidv4();
    for (const text of ['a', 'b', 'c']) {
      await dal.saveMessage({ userId: user }, { messageId: uuidv4(), conversationId, text });
      await tick();
    }
    const messages = await dal.getMessages({ conversationId });
    expect(messages.map((m) => m.text)).toEqual(['a', 'b', 'c']);
  });

  it('deleteMessages scopes strictly to the provided filter (user / conversationIds)', async () => {
    const userA = userId();
    const userB = userId();
    const convoA = uuidv4();
    const convoB = uuidv4();
    await dal.saveMessage({ userId: userA }, { messageId: uuidv4(), conversationId: convoA, text: '1' });
    await dal.saveMessage({ userId: userA }, { messageId: uuidv4(), conversationId: convoB, text: '2' });
    await dal.saveMessage({ userId: userB }, { messageId: uuidv4(), conversationId: convoA, text: '3' });

    const res = await dal.deleteMessages({ user: userA, conversationIds: [convoA] });
    expect(res.deletedCount).toBe(1);
    // userA's other conversation and userB's message survive.
    expect(await dal.getMessages({ conversationId: convoB })).toHaveLength(1);
    expect(await dal.getMessages({ user: userB })).toHaveLength(1);
  });

  it('deleteMessagesSince deletes only messages STRICTLY newer than the anchor', async () => {
    const user = userId();
    const conversationId = uuidv4();
    const anchorId = uuidv4();
    await dal.saveMessage({ userId: user }, { messageId: uuidv4(), conversationId, text: 'old' });
    await tick();
    await dal.saveMessage({ userId: user }, { messageId: anchorId, conversationId, text: 'anchor' });
    await tick();
    await dal.saveMessage({ userId: user }, { messageId: uuidv4(), conversationId, text: 'newer' });

    const res = await dal.deleteMessagesSince(user, { messageId: anchorId, conversationId });
    expect(res?.deletedCount).toBe(1);

    const remaining = await dal.getMessages({ conversationId });
    // Anchor and everything older than it are retained; the anchor itself is NOT deleted.
    expect(remaining.map((m) => m.text)).toEqual(['old', 'anchor']);
  });

  it('deleteMessagesSince returns undefined when the anchor does not belong to the user', async () => {
    const res = await dal.deleteMessagesSince('nobody', {
      messageId: 'missing',
      conversationId: uuidv4(),
    });
    expect(res).toBeUndefined();
  });

  it('getMessagesByCursor: desc-by-createdAt with a SECOND-PRECISION string cursor', async () => {
    const user = userId();
    const conversationId = uuidv4();
    const texts: string[] = [];
    // QUIRK (captured, not endorsed): nextCursor is `String(createdAt)`, i.e. a
    // Date.toString() with NO millisecond component. Two messages in the SAME
    // wall-clock second straddling a page boundary are therefore skipped, because
    // the next page filters `createdAt < <second-truncated cursor>`. We space
    // messages >1s apart so each lands in a distinct second and pagination is
    // lossless; the ms-truncation itself is the discovered behavior.
    for (let i = 0; i < 3; i++) {
      const text = `m${i}`;
      texts.push(text);
      await dal.saveMessage({ userId: user }, { messageId: uuidv4(), conversationId, text });
      await new Promise((resolve) => setTimeout(resolve, 1100));
    }

    const page1 = await dal.getMessagesByCursor({ conversationId }, { limit: 2 });
    expect(page1.messages).toHaveLength(2);
    // default sort is createdAt desc → newest first
    expect(page1.messages.map((m) => m.text)).toEqual(['m2', 'm1']);
    expect(page1.nextCursor).toBeTruthy();
    // The cursor is a bare Date.toString() (second precision, no ".NNN" millis).
    expect(page1.nextCursor).not.toMatch(/\.\d{3}/);

    const seen = new Set(page1.messages.map((m) => m.text));
    let cursor = page1.nextCursor;
    let guard = 0;
    while (cursor && guard++ < 10) {
      const page: Awaited<ReturnType<AllMethods['getMessagesByCursor']>> =
        await dal.getMessagesByCursor({ conversationId }, { limit: 2, cursor });
      for (const m of page.messages) {
        expect(seen.has(m.text)).toBe(false);
        seen.add(m.text);
      }
      cursor = page.nextCursor;
    }
    expect([...seen].sort()).toEqual(texts.slice().sort());
  });
});

describe('DAL characterization — conversations', () => {
  it('saveConvo upserts and MERGES fields across saves (unspecified fields persist)', async () => {
    const user = userId();
    const conversationId = uuidv4();
    const created = await dal.saveConvo(
      { userId: user },
      { conversationId, title: 'A', model: 'gpt-4' },
    );
    expect(created).toMatchObject({ conversationId, title: 'A', model: 'gpt-4' });

    // Second save omits `model`; because the update is a field-merge $set, model persists.
    const merged = await dal.saveConvo({ userId: user }, { conversationId, title: 'B' });
    expect(merged).toMatchObject({ conversationId, title: 'B', model: 'gpt-4' });
  });

  it('saveConvo with noUpsert returns null for a conversation that does not exist', async () => {
    const user = userId();
    const result = await dal.saveConvo(
      { userId: user },
      { conversationId: uuidv4(), title: 'ghost' },
      { noUpsert: true },
    );
    expect(result).toBeNull();
  });

  it('getConvo scopes to (user, conversationId)', async () => {
    const user = userId();
    const conversationId = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId, title: 'mine' });
    expect((await dal.getConvo(user, conversationId))?.title).toBe('mine');
    expect(await dal.getConvo('other', conversationId)).toBeNull();
  });

  it('getConvoTitle returns stored title, else the "New Chat" default', async () => {
    const user = userId();
    const withTitle = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId: withTitle, title: 'Named' });
    expect(await dal.getConvoTitle(user, withTitle)).toBe('Named');
    // Missing conversation → default label (current behavior).
    expect(await dal.getConvoTitle(user, uuidv4())).toBe('New Chat');
  });

  it('getConvosByCursor: desc-by-updatedAt, base64 composite cursor with NO id tiebreaker', async () => {
    const user = userId();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const conversationId = uuidv4();
      ids.push(conversationId);
      await dal.saveConvo({ userId: user }, { conversationId, title: `c${i}` });
      await tick();
    }

    const page1 = await dal.getConvosByCursor(user, { limit: 2 });
    expect(page1.conversations).toHaveLength(2);
    // newest first
    expect(page1.conversations.map((c) => c.title)).toEqual(['c4', 'c3']);
    expect(page1.nextCursor).toBeTruthy();

    // The cursor is base64(JSON) and, when sorting by updatedAt, its secondary
    // tiebreaker IS updatedAt again — there is no independent id tiebreaker.
    const decoded = JSON.parse(Buffer.from(page1.nextCursor as string, 'base64').toString());
    expect(decoded).toHaveProperty('primary');
    expect(decoded).toHaveProperty('secondary');
    expect(decoded.primary).toBe(decoded.secondary);

    const seen = new Set(page1.conversations.map((c) => c.title));
    let cursor = page1.nextCursor;
    let guard = 0;
    while (cursor && guard++ < 10) {
      const page = await dal.getConvosByCursor(user, { limit: 2, cursor });
      for (const c of page.conversations) {
        expect(seen.has(c.title as string)).toBe(false);
        seen.add(c.title as string);
      }
      cursor = page.nextCursor;
    }
    expect(seen.size).toBe(5);
  });

  it('getConvosByCursor rejects an invalid sortBy field', async () => {
    await expect(dal.getConvosByCursor(userId(), { sortBy: 'bogus' })).rejects.toThrow(
      /Invalid sortBy field/,
    );
  });

  it('deleteConvos cascades to messages and returns conversationIds; throws when nothing matches', async () => {
    const user = userId();
    const conversationId = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId, title: 'doomed' });
    await dal.saveMessage({ userId: user }, { messageId: uuidv4(), conversationId, text: 'x' });

    const res = await dal.deleteConvos(user, { conversationId });
    expect(res.deletedCount).toBe(1);
    expect(res.conversationIds).toEqual([conversationId]);
    expect(res.messages.deletedCount).toBe(1);
    expect(await dal.getConvo(user, conversationId)).toBeNull();
    expect(await dal.getMessages({ conversationId })).toHaveLength(0);

    // Deleting an already-gone conversation throws (current behavior).
    await expect(dal.deleteConvos(user, { conversationId })).rejects.toThrow(
      'Conversation not found or already deleted.',
    );
  });
});

describe('DAL characterization — conversation tags', () => {
  it('createConversationTag is idempotent and assigns incrementing positions', async () => {
    const user = userId();
    const first = await dal.createConversationTag(user, { tag: 't1' });
    expect(first?.position).toBe(1);
    expect(first?.count).toBe(0);

    const second = await dal.createConversationTag(user, { tag: 't2' });
    expect(second?.position).toBe(2);

    // Re-creating an existing tag returns the existing record unchanged.
    const dup = await dal.createConversationTag(user, { tag: 't1' });
    expect(dup?.position).toBe(1);
    const tags = await dal.getConversationTags(user);
    expect(tags.map((t) => t.tag)).toEqual(['t1', 't2']);
  });

  it('createConversationTag with addToConversation seeds count=1 and tags the conversation', async () => {
    const user = userId();
    const conversationId = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId, title: 'c' });

    const created = await dal.createConversationTag(user, {
      tag: 'starred',
      addToConversation: true,
      conversationId,
    });
    expect(created?.count).toBe(1);
    expect((await dal.getConvo(user, conversationId))?.tags).toContain('starred');
  });

  it('updateTagsForConversation adjusts per-tag counts by the add/remove delta', async () => {
    const user = userId();
    const conversationId = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId, title: 'c' });

    await dal.updateTagsForConversation(user, conversationId, ['x', 'y']);
    let tags = await dal.getConversationTags(user);
    expect(tags.find((t) => t.tag === 'x')?.count).toBe(1);
    expect(tags.find((t) => t.tag === 'y')?.count).toBe(1);

    // Swap y→z: y decrements, z increments (created via upsert), x untouched.
    const finalTags = await dal.updateTagsForConversation(user, conversationId, ['x', 'z']);
    expect(finalTags.sort()).toEqual(['x', 'z']);
    tags = await dal.getConversationTags(user);
    expect(tags.find((t) => t.tag === 'x')?.count).toBe(1);
    expect(tags.find((t) => t.tag === 'y')?.count).toBe(0);
    expect(tags.find((t) => t.tag === 'z')?.count).toBe(1);
  });

  it('deleteConversationTag removes the tag, pulls it from conversations, and reindexes positions', async () => {
    const user = userId();
    const conversationId = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId, title: 'c' });
    await dal.createConversationTag(user, { tag: 'a' });
    await dal.createConversationTag(user, {
      tag: 'b',
      addToConversation: true,
      conversationId,
    });
    await dal.createConversationTag(user, { tag: 'c' });

    await dal.deleteConversationTag(user, 'b');
    const tags = await dal.getConversationTags(user);
    expect(tags.map((t) => t.tag)).toEqual(['a', 'c']);
    // remaining positions are compacted (1,2), not (1,3)
    expect(tags.map((t) => t.position)).toEqual([1, 2]);
    expect((await dal.getConvo(user, conversationId))?.tags ?? []).not.toContain('b');
  });

  it('deleteConvos decrements the bookmark counts of the deleted conversation tags', async () => {
    const user = userId();
    const conversationId = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId, title: 'c' });
    await dal.updateTagsForConversation(user, conversationId, ['shared']);
    expect((await dal.getConversationTags(user)).find((t) => t.tag === 'shared')?.count).toBe(1);

    await dal.deleteConvos(user, { conversationId });
    expect((await dal.getConversationTags(user)).find((t) => t.tag === 'shared')?.count).toBe(0);
  });
});

describe('DAL characterization — token spend, transactions & balance', () => {
  const spendModel = 'gpt-4';

  it('spendTokens writes prompt+completion ledger rows and decrements the balance', async () => {
    const user = await seedPgUser();
    await dal.upsertBalanceFields(user, { tokenCredits: 1_000_000 });

    await dal.spendTokens(
      { user, conversationId: uuidv4(), model: spendModel, balance: { enabled: true } },
      { promptTokens: 100, completionTokens: 50 },
    );

    const txns = await dal.getTransactions({ user });
    expect(txns).toHaveLength(2);
    expect(txns.map((t) => t.tokenType).sort()).toEqual(['completion', 'prompt']);

    const balance = await dal.findBalanceByUser(user);
    expect(balance?.tokenCredits).toBeLessThan(1_000_000);
  });

  it('spendTokens clamps the balance at zero (GREATEST(0, ...)), never negative', async () => {
    const user = await seedPgUser();
    await dal.upsertBalanceFields(user, { tokenCredits: 500 });

    await dal.spendTokens(
      { user, conversationId: uuidv4(), model: spendModel, balance: { enabled: true } },
      { promptTokens: 10_000, completionTokens: 5_000 },
    );

    const balance = await dal.findBalanceByUser(user);
    expect(balance?.tokenCredits).toBe(0);
  });

  it('spendTokens with balance disabled records ledger rows but leaves the balance untouched', async () => {
    const user = await seedPgUser();
    await dal.upsertBalanceFields(user, { tokenCredits: 777 });

    await dal.spendTokens(
      { user, conversationId: uuidv4(), model: spendModel, balance: { enabled: false } },
      { promptTokens: 100, completionTokens: 50 },
    );

    expect(await dal.getTransactions({ user })).toHaveLength(2);
    expect((await dal.findBalanceByUser(user))?.tokenCredits).toBe(777);
  });

  it('createTransaction returns the post-decrement balance and a signed token delta', async () => {
    const user = await seedPgUser();
    await dal.upsertBalanceFields(user, { tokenCredits: 1_000_000 });

    const result = await dal.createTransaction({
      user,
      conversationId: uuidv4(),
      model: spendModel,
      tokenType: 'completion',
      rawAmount: -100,
      balance: { enabled: true },
    });

    expect(result).toBeDefined();
    expect(result?.balance).toBeLessThan(1_000_000);
    // The token-type-keyed field carries the (negative) applied value.
    expect(result?.completion).toBeLessThan(0);
  });

  it('updateBalance upserts a balance row and clamps increments at zero', async () => {
    const user = await seedPgUser();
    const created = await dal.updateBalance({ user, incrementValue: 300 });
    expect(created.tokenCredits).toBe(300);

    const clamped = await dal.updateBalance({ user, incrementValue: -1000 });
    expect(clamped.tokenCredits).toBe(0);
  });
});

describe('DAL characterization — tokens', () => {
  it('createToken derives expiresAt from expiresIn and is findable', async () => {
    const userIdHex = await seedPgUser();
    const before = Date.now();
    const token = await dal.createToken({
      userId: userIdHex,
      token: 'raw-token',
      type: 'reset',
      identifier: 'id-1',
      expiresIn: 3600,
    });
    expect(token.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 3600 * 1000 - 1000);

    const found = await dal.findToken({ userId: userIdHex, token: 'raw-token' });
    expect(found?.identifier).toBe('id-1');
  });

  it('findToken/deleteTokens normalize the QUERY email to lowercase', async () => {
    // NB (captured): createToken does NOT normalize the stored email, but
    // findToken/deleteTokens lowercase the query. So a token stored lowercase is
    // matched by an uppercase lookup; a token stored mixed-case would NOT be.
    const userIdHex = await seedPgUser();
    await dal.createToken({
      userId: userIdHex,
      token: 'e-token',
      email: 'mixed@case.com',
      type: 'verify',
      expiresIn: 3600,
    });

    const found = await dal.findToken({ email: 'MIXED@CASE.COM' });
    expect(found?.token).toBe('e-token');

    const del = await dal.deleteTokens({ email: 'Mixed@Case.Com' });
    expect(del.deletedCount).toBe(1);
  });

  it('deleteTokens uses AND semantics across provided fields', async () => {
    const userIdHex = await seedPgUser();
    await dal.createToken({ userId: userIdHex, token: 'a', type: 't', expiresIn: 3600 });
    await dal.createToken({ userId: userIdHex, token: 'b', type: 't', expiresIn: 3600 });

    // token 'a' AND a non-matching identifier → deletes nothing.
    const none = await dal.deleteTokens({ token: 'a', identifier: 'no-match' });
    expect(none.deletedCount).toBe(0);

    const one = await dal.deleteTokens({ token: 'a' });
    expect(one.deletedCount).toBe(1);
    expect(await dal.findToken({ userId: userIdHex, token: 'a' })).toBeNull();
  });

  it('deleteTokens throws when no query field is provided', async () => {
    await expect(dal.deleteTokens({})).rejects.toThrow(
      'At least one query parameter must be provided',
    );
  });
});

describe('DAL characterization — sessions', () => {
  it('createSession persists a session findable by its refresh token', async () => {
    const user = await seedPgUser();
    const { session, refreshToken } = await dal.createSession(user);
    expect(refreshToken).toBeTruthy();
    expect(session).toBeTruthy();

    const found = await dal.findSession({ refreshToken });
    expect(found).not.toBeNull();
    expect(String(found?.user)).toBe(user);
    expect(await dal.countActiveSessions(user)).toBe(1);
  });

  it('deleteSession removes by refresh token; deleteAllUserSessions clears the rest', async () => {
    const user = await seedPgUser();
    const { refreshToken } = await dal.createSession(user);
    await dal.createSession(user);
    expect(await dal.countActiveSessions(user)).toBe(2);

    const del = await dal.deleteSession({ refreshToken });
    expect(del.deletedCount).toBe(1);
    expect(await dal.countActiveSessions(user)).toBe(1);

    await dal.deleteAllUserSessions(user);
    expect(await dal.countActiveSessions(user)).toBe(0);
  });

  it('findSession with no params rejects (the specific error is wrapped as the generic one)', async () => {
    // The inner INVALID_SEARCH_PARAMS error is swallowed by findSession's catch and
    // re-thrown as the generic 'Failed to find session' (captured behavior).
    await expect(dal.findSession({})).rejects.toThrow('Failed to find session');
  });
});

describe('DAL characterization — tool favorites', () => {
  it('addToolFavorite is idempotent (added:false on repeat) and removeToolFavorite reports removal', async () => {
    // ToolFavorite.user is an ObjectId ref, so the id must be ObjectId-valid today.
    const user = hexId();
    const params = { userId: user, itemType: 'tool' as const, itemId: 'calc' };

    expect(await dal.addToolFavorite(params)).toEqual({ ok: true, added: true });
    expect(await dal.addToolFavorite(params)).toEqual({ ok: true, added: false });

    const favorites = await dal.getToolFavorites(user);
    expect(favorites).toHaveLength(1);
    expect(favorites[0].itemId).toBe('calc');

    expect(await dal.removeToolFavorite(params)).toEqual({ ok: true, removed: true });
    // Removing again is a no-op that reports removed:false.
    expect(await dal.removeToolFavorite(params)).toEqual({ ok: true, removed: false });
    expect(await dal.getToolFavorites(user)).toHaveLength(0);
  });
});

describe('DAL characterization — presets', () => {
  it('savePreset upserts, and setting a new default clears the previous default', async () => {
    const user = userId();
    const p1 = uuidv4();
    const p2 = uuidv4();

    await dal.savePreset(user, { presetId: p1, title: 'First', defaultPreset: true });
    let stored = await dal.getPreset(user, p1);
    expect(stored).toMatchObject({ presetId: p1, defaultPreset: true, order: 0 });

    // Making p2 the default unsets p1's default flag.
    await dal.savePreset(user, { presetId: p2, title: 'Second', defaultPreset: true });
    stored = await dal.getPreset(user, p1);
    expect((stored as { defaultPreset?: boolean }).defaultPreset).toBeUndefined();
    expect((await dal.getPreset(user, p2) as { defaultPreset?: boolean }).defaultPreset).toBe(true);
  });

  it('getPresets sorts by order asc then updatedAt desc; deletePresets scopes to the user', async () => {
    const user = userId();
    const withOrder = uuidv4();
    const noOrder = uuidv4();
    await dal.savePreset(user, { presetId: noOrder, title: 'NoOrder' });
    await dal.savePreset(user, { presetId: withOrder, title: 'Ordered', order: 1 });

    const presets = await dal.getPresets(user);
    expect(Array.isArray(presets)).toBe(true);
    // Explicit order (1) sorts ahead of the default order sentinel (10000).
    expect((presets as Array<{ presetId?: string }>)[0].presetId).toBe(withOrder);

    const del = await dal.deletePresets(user, { presetId: withOrder });
    expect(del.deletedCount).toBe(1);
    expect((await dal.getPresets(user) as Array<unknown>)).toHaveLength(1);
  });
});

describe('DAL characterization — shared links', () => {
  it('createSharedLink snapshots the conversation, getSharedMessages anonymizes, and duplicates throw', async () => {
    const user = userId();
    const conversationId = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId, title: 'Shared Convo' });
    await dal.saveMessage({ userId: user }, { messageId: uuidv4(), conversationId, text: 'hi' });
    await dal.saveMessage({ userId: user }, { messageId: uuidv4(), conversationId, text: 'bye' });

    const created = await dal.createSharedLink(user, conversationId);
    expect(created.shareId).toBeTruthy();
    expect(created.conversationId).toBe(conversationId);

    const link = await dal.getSharedLink(user, conversationId);
    expect(link.shareId).toBe(created.shareId);

    const shared = await dal.getSharedMessages(created.shareId as string);
    expect(shared?.messages).toHaveLength(2);
    // The public conversationId is anonymized (not the real one).
    expect(shared?.conversationId).not.toBe(conversationId);

    // A second share for the same (user, conversation) is rejected.
    await expect(dal.createSharedLink(user, conversationId)).rejects.toThrow('Share already exists');
  });

  it('createSharedLink throws when the conversation has no messages', async () => {
    const user = userId();
    const conversationId = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId, title: 'Empty' });
    await expect(dal.createSharedLink(user, conversationId)).rejects.toThrow('No messages to share');
  });

  it('deleteSharedLink removes the link', async () => {
    const user = userId();
    const conversationId = uuidv4();
    await dal.saveConvo({ userId: user }, { conversationId, title: 'ToDelete' });
    await dal.saveMessage({ userId: user }, { messageId: uuidv4(), conversationId, text: 'x' });
    const created = await dal.createSharedLink(user, conversationId);

    await dal.deleteSharedLink(user, created.shareId as string);
    expect((await dal.getSharedLink(user, conversationId)).shareId).toBeNull();
  });
});

describe('DAL characterization — tool calls', () => {
  it('createToolCall then read by id, message, and conversation; update; delete-by-user', async () => {
    // ToolCall.user is an ObjectId ref, so the id must be ObjectId-valid today.
    const user = hexId();
    const conversationId = uuidv4();
    const messageId = uuidv4();
    const created = await dal.createToolCall({
      user,
      conversationId,
      messageId,
      toolId: 'search',
      result: 'r1',
    });
    const id = (created as { _id: { toString: () => string } })._id.toString();

    expect((await dal.getToolCallById(id))?.messageId).toBe(messageId);
    expect(await dal.getToolCallsByConvo(conversationId, user)).toHaveLength(1);
    expect(await dal.getToolCallsByMessage(messageId, user)).toHaveLength(1);

    const updated = await dal.updateToolCall(id, { result: 'r2' });
    expect((updated as { result?: string })?.result).toBe('r2');

    const del = await dal.deleteToolCalls(user, conversationId);
    expect(del.deletedCount).toBe(1);
    expect(await dal.getToolCallsByConvo(conversationId, user)).toHaveLength(0);
  });
});

describe('DAL characterization — memories', () => {
  it('createMemory rejects duplicate keys; setMemory upserts', async () => {
    const user = hexId();
    expect(await dal.createMemory({ userId: user, key: 'name', value: 'Ada', tokenCount: 3 })).toEqual({
      ok: true,
    });
    await expect(
      dal.createMemory({ userId: user, key: 'name', value: 'again' }),
    ).rejects.toThrow('Memory with this key already exists');

    // setMemory overwrites in place.
    await dal.setMemory({ userId: user, key: 'name', value: 'Grace', tokenCount: 5 });
    const memories = await dal.getUserMemories({ userId: user });
    expect(memories).toHaveLength(1);
    expect(memories[0].value).toBe('Grace');
  });

  it('the reserved key "nothing" is a no-op returning ok:false', async () => {
    const user = hexId();
    expect(await dal.createMemory({ userId: user, key: 'nothing', value: 'v' })).toEqual({
      ok: false,
    });
    expect(await dal.setMemory({ userId: user, key: 'NOTHING', value: 'v' })).toEqual({ ok: false });
    expect(await dal.getUserMemories({ userId: user })).toHaveLength(0);
  });

  it('memories are partitioned by agentId; the personal pool excludes agent-scoped entries', async () => {
    const user = hexId();
    await dal.setMemory({ userId: user, key: 'shared', value: 'pool' });
    await dal.setMemory({ userId: user, key: 'scoped', value: 'agent', agentId: 'agent-1' });

    // Personal pool (no agentId) only sees the un-scoped entry.
    expect((await dal.getUserMemories({ userId: user })).map((m) => m.key)).toEqual(['shared']);
    expect((await dal.getUserMemories({ userId: user, agentId: 'agent-1' })).map((m) => m.key)).toEqual([
      'scoped',
    ]);
    // getAllUserMemories spans every partition.
    expect(await dal.getAllUserMemories(user)).toHaveLength(2);
  });

  it('getFormattedMemories renders keyed/unkeyed text and totals tokens', async () => {
    const user = hexId();
    await dal.setMemory({ userId: user, key: 'a', value: 'first', tokenCount: 2 });
    await dal.setMemory({ userId: user, key: 'b', value: 'second', tokenCount: 3 });

    const formatted = await dal.getFormattedMemories({ userId: user });
    expect(formatted.totalTokens).toBe(5);
    expect(formatted.withKeys).toContain('"key": "a"');
    expect(formatted.withoutKeys).toContain('first');

    expect(await dal.deleteAllUserMemories(user)).toBe(2);
    expect(await dal.getAllUserMemories(user)).toHaveLength(0);
  });
});
