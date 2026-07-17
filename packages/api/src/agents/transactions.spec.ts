import mongoose from 'mongoose';
import { v7 as uuidv7 } from 'uuid';
import { CANCEL_RATE, createMethods, setDbForTests } from '@librechat/data-schemas';
import { createTestDb, seedUser, truncateAllTables } from '@librechat/data-schemas/testing';
import type { IBalance, ITransaction } from '@librechat/data-schemas';
import type { PricingFns, TxMetadata, PreparedEntry } from './transactions';
import {
  prepareStructuredTokenSpend,
  bulkWriteTransactions,
  prepareTokenSpend,
} from './transactions';

// Mock only the logger; every other export (setDbForTests, createMethods, …) stays real so the
// injected test DB and the method code share one module instance (p2-conventions §7).
jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return {
    ...actual,
    logger: {
      debug: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
    },
  };
});

// The published `./testing` subpath ships no `.d.ts`, so `createTestDb`'s handle loses the opaque
// brand that `setDbForTests` expects. Bridge the two views with one widening assertion.
const injectTestDb = setDbForTests as (handle: unknown) => void;

let t: Awaited<ReturnType<typeof createTestDb>>;
let dbMethods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  t = await createTestDb();
  injectTestDb(t.app);
  dbMethods = createMethods(mongoose);
});

afterAll(async () => {
  injectTestDb(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  await seedUser(t.db, { id: testUserId });
});

/** `conversation_id`/`message_id` are `uuid` columns now — fixtures must be valid uuids. */
const testUserId = uuidv7();
const testConversationId = uuidv7();
const testMessageId = uuidv7();

/** `Balance.create` parity: seed a user's balance row via the DAL upsert. */
const createBalance = (user: string, tokenCredits: number): Promise<IBalance | null> =>
  dbMethods.upsertBalanceFields(user, { tokenCredits });

/** `Balance.findOne({ user }).lean()` parity. */
const findBalance = (user: string): Promise<IBalance | null> => dbMethods.findBalanceByUser(user);

/** `Transaction.find({ user }).lean()` parity. */
const findTransactions = (user: string): Promise<ITransaction[]> =>
  dbMethods.getTransactions({ user });

/** `Transaction.countDocuments()` parity — count over all seeded users. */
const countAllTransactions = async (): Promise<number> =>
  (await dbMethods.getTransactions({})).length;

const baseTxData: TxMetadata = {
  user: testUserId,
  context: 'message',
  conversationId: testConversationId,
  model: 'gpt-4',
  messageId: testMessageId,
  balance: { enabled: true },
  transactions: { enabled: true },
};

const mockPricing: PricingFns = {
  getMultiplier: jest.fn().mockReturnValue(2),
  getCacheMultiplier: jest.fn().mockReturnValue(null),
};

describe('prepareTokenSpend', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should prepare prompt + completion entries', () => {
    const entries = prepareTokenSpend(
      baseTxData,
      { promptTokens: 100, completionTokens: 50 },
      mockPricing,
    );
    expect(entries).toHaveLength(2);
    expect(entries[0].doc.tokenType).toBe('prompt');
    expect(entries[1].doc.tokenType).toBe('completion');
  });

  it('should return empty array when transactions disabled', () => {
    const txData = { ...baseTxData, transactions: { enabled: false } };
    const entries = prepareTokenSpend(
      txData,
      { promptTokens: 100, completionTokens: 50 },
      mockPricing,
    );
    expect(entries).toHaveLength(0);
  });

  it('should filter out NaN rawAmount entries', () => {
    const entries = prepareTokenSpend(
      baseTxData,
      { promptTokens: NaN, completionTokens: 50 },
      mockPricing,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].doc.tokenType).toBe('completion');
  });

  it('should handle promptTokens only', () => {
    const entries = prepareTokenSpend(baseTxData, { promptTokens: 100 }, mockPricing);
    expect(entries).toHaveLength(1);
    expect(entries[0].doc.tokenType).toBe('prompt');
  });

  it('should handle completionTokens only', () => {
    const entries = prepareTokenSpend(baseTxData, { completionTokens: 50 }, mockPricing);
    expect(entries).toHaveLength(1);
    expect(entries[0].doc.tokenType).toBe('completion');
  });

  it('should handle zero tokens', () => {
    const entries = prepareTokenSpend(
      baseTxData,
      { promptTokens: 0, completionTokens: 0 },
      mockPricing,
    );
    expect(entries).toHaveLength(2);
    expect(entries[0].doc.rawAmount).toBe(0);
    expect(entries[1].doc.rawAmount).toBe(0);
  });

  it('should calculate tokenValue using pricing multiplier', () => {
    (mockPricing.getMultiplier as jest.Mock).mockReturnValue(3);
    const entries = prepareTokenSpend(
      baseTxData,
      { promptTokens: 100, completionTokens: 50 },
      mockPricing,
    );
    expect(entries[0].doc.rate).toBe(3);
    expect(entries[0].doc.tokenValue).toBe(-100 * 3);
    expect(entries[1].doc.rate).toBe(3);
    expect(entries[1].doc.tokenValue).toBe(-50 * 3);
  });

  it('should pass valueKey to getMultiplier', () => {
    prepareTokenSpend(baseTxData, { promptTokens: 100 }, mockPricing);
    expect(mockPricing.getMultiplier).toHaveBeenCalledWith(
      expect.objectContaining({ tokenType: 'prompt', model: 'gpt-4' }),
    );
  });

  it('should carry balance config on each entry', () => {
    const entries = prepareTokenSpend(
      baseTxData,
      { promptTokens: 100, completionTokens: 50 },
      mockPricing,
    );
    for (const entry of entries) {
      expect(entry.balance).toEqual({ enabled: true });
    }
  });
});

describe('prepareTokenSpend — CANCEL_RATE', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (mockPricing.getMultiplier as jest.Mock).mockReturnValue(2);
  });

  it('should apply CANCEL_RATE to completion tokens with incomplete context', () => {
    const txData: TxMetadata = { ...baseTxData, context: 'incomplete' };
    const entries = prepareTokenSpend(
      txData,
      { promptTokens: 100, completionTokens: 50 },
      mockPricing,
    );
    const completion = entries.find((e) => e.doc.tokenType === 'completion');
    expect(completion).toBeDefined();
    expect(completion!.doc.rate).toBe(2 * CANCEL_RATE);
    expect(completion!.doc.tokenValue).toBe(Math.ceil(-50 * 2 * CANCEL_RATE));
  });

  it('should NOT apply CANCEL_RATE to prompt tokens with incomplete context', () => {
    const txData: TxMetadata = { ...baseTxData, context: 'incomplete' };
    const entries = prepareTokenSpend(
      txData,
      { promptTokens: 100, completionTokens: 50 },
      mockPricing,
    );
    const prompt = entries.find((e) => e.doc.tokenType === 'prompt');
    expect(prompt!.doc.rate).toBe(2);
  });

  it('should NOT apply CANCEL_RATE for abort context', () => {
    const txData: TxMetadata = { ...baseTxData, context: 'abort' };
    const entries = prepareTokenSpend(txData, { completionTokens: 50 }, mockPricing);
    expect(entries[0].doc.rate).toBe(2);
  });
});

describe('prepareStructuredTokenSpend', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (mockPricing.getMultiplier as jest.Mock).mockReturnValue(2);
    (mockPricing.getCacheMultiplier as jest.Mock).mockReturnValue(null);
  });

  it('should prepare prompt + completion for structured tokens', () => {
    const entries = prepareStructuredTokenSpend(
      baseTxData,
      { promptTokens: { input: 100, write: 50, read: 30 }, completionTokens: 80 },
      mockPricing,
    );
    expect(entries).toHaveLength(2);
    expect(entries[0].doc.tokenType).toBe('prompt');
    expect(entries[0].doc.inputTokens).toBe(-100);
    expect(entries[0].doc.writeTokens).toBe(-50);
    expect(entries[0].doc.readTokens).toBe(-30);
    expect(entries[1].doc.tokenType).toBe('completion');
  });

  it('should use cache multipliers when available', () => {
    (mockPricing.getCacheMultiplier as jest.Mock).mockImplementation(({ cacheType }) => {
      if (cacheType === 'write') {
        return 5;
      }
      if (cacheType === 'read') {
        return 0.5;
      }
      return null;
    });

    const entries = prepareStructuredTokenSpend(
      baseTxData,
      { promptTokens: { input: 100, write: 50, read: 30 }, completionTokens: 0 },
      mockPricing,
    );
    const prompt = entries.find((e) => e.doc.tokenType === 'prompt');
    expect(prompt).toBeDefined();
    expect(prompt!.doc.rateDetail).toEqual({ input: 2, write: 5, read: 0.5 });
  });

  it('should return empty when transactions disabled', () => {
    const txData = { ...baseTxData, transactions: { enabled: false } };
    const entries = prepareStructuredTokenSpend(
      txData,
      { promptTokens: { input: 100 }, completionTokens: 50 },
      mockPricing,
    );
    expect(entries).toHaveLength(0);
  });

  it('should handle zero totalPromptTokens (fallback rate)', () => {
    const entries = prepareStructuredTokenSpend(
      baseTxData,
      { promptTokens: { input: 0, write: 0, read: 0 }, completionTokens: 50 },
      mockPricing,
    );
    const prompt = entries.find((e) => e.doc.tokenType === 'prompt');
    expect(prompt).toBeDefined();
    expect(prompt!.doc.rate).toBe(2);
  });
});

describe('bulkWriteTransactions (real DB)', () => {
  it('should return early for empty docs without DB writes', async () => {
    const dbOps = {
      insertMany: dbMethods.bulkInsertTransactions,
      updateBalance: dbMethods.updateBalance,
    };
    await bulkWriteTransactions({ user: testUserId, docs: [] }, dbOps);
    const txCount = await countAllTransactions();
    expect(txCount).toBe(0);
  });

  it('should insert transaction documents into the database', async () => {
    const docs: PreparedEntry[] = [
      {
        doc: {
          user: testUserId,
          conversationId: testConversationId,
          tokenType: 'prompt',
          tokenValue: -200,
          rate: 2,
          rawAmount: -100,
        },
        tokenValue: -200,
        balance: { enabled: true },
      },
      {
        doc: {
          user: testUserId,
          conversationId: testConversationId,
          tokenType: 'completion',
          tokenValue: -100,
          rate: 2,
          rawAmount: -50,
        },
        tokenValue: -100,
        balance: { enabled: true },
      },
    ];
    const dbOps = {
      insertMany: dbMethods.bulkInsertTransactions,
      updateBalance: dbMethods.updateBalance,
    };
    await bulkWriteTransactions({ user: testUserId, docs }, dbOps);

    const saved = await findTransactions(testUserId);
    expect(saved).toHaveLength(2);
    expect(saved.map((tx) => tx.tokenType).sort()).toEqual(['completion', 'prompt']);
  });

  it('should create balance document and update credits', async () => {
    const docs: PreparedEntry[] = [
      {
        doc: {
          user: testUserId,
          conversationId: testConversationId,
          tokenType: 'prompt',
          tokenValue: -300,
        },
        tokenValue: -300,
        balance: { enabled: true },
      },
    ];
    const dbOps = {
      insertMany: dbMethods.bulkInsertTransactions,
      updateBalance: dbMethods.updateBalance,
    };
    await bulkWriteTransactions({ user: testUserId, docs }, dbOps);

    const bal = await findBalance(testUserId);
    expect(bal).toBeDefined();
    expect(bal!.tokenCredits).toBe(0);
  });

  it('should NOT update balance when no docs have balance enabled', async () => {
    const docs: PreparedEntry[] = [
      {
        doc: {
          user: testUserId,
          conversationId: testConversationId,
          tokenType: 'prompt',
          tokenValue: -100,
        },
        tokenValue: -100,
        balance: { enabled: false },
      },
    ];
    const dbOps = {
      insertMany: dbMethods.bulkInsertTransactions,
      updateBalance: dbMethods.updateBalance,
    };
    await bulkWriteTransactions({ user: testUserId, docs }, dbOps);

    const txns = await findTransactions(testUserId);
    expect(txns).toHaveLength(1);
    const bal = await findBalance(testUserId);
    expect(bal).toBeNull();
  });

  it('should only sum tokenValue from balance-enabled docs', async () => {
    await createBalance(testUserId, 1000);

    const docs: PreparedEntry[] = [
      {
        doc: {
          user: testUserId,
          conversationId: testConversationId,
          tokenType: 'prompt',
          tokenValue: -100,
        },
        tokenValue: -100,
        balance: { enabled: true },
      },
      {
        doc: {
          user: testUserId,
          conversationId: testConversationId,
          tokenType: 'completion',
          tokenValue: -50,
        },
        tokenValue: -50,
        balance: { enabled: false },
      },
    ];
    const dbOps = {
      insertMany: dbMethods.bulkInsertTransactions,
      updateBalance: dbMethods.updateBalance,
    };
    await bulkWriteTransactions({ user: testUserId, docs }, dbOps);

    const bal = await findBalance(testUserId);
    expect(bal!.tokenCredits).toBe(900);
  });

  it('should handle null balance gracefully', async () => {
    const docs: PreparedEntry[] = [
      {
        doc: {
          user: testUserId,
          conversationId: testConversationId,
          tokenType: 'prompt',
          tokenValue: -100,
        },
        tokenValue: -100,
        balance: null,
      },
    ];
    const dbOps = {
      insertMany: dbMethods.bulkInsertTransactions,
      updateBalance: dbMethods.updateBalance,
    };
    await bulkWriteTransactions({ user: testUserId, docs }, dbOps);

    const txns = await findTransactions(testUserId);
    expect(txns).toHaveLength(1);
    const bal = await findBalance(testUserId);
    expect(bal).toBeNull();
  });
});

describe('end-to-end: prepare → bulk write → verify', () => {
  it('should prepare, write, and correctly update balance for standard tokens', async () => {
    await createBalance(testUserId, 10000);
    (mockPricing.getMultiplier as jest.Mock).mockReturnValue(2);

    const entries = prepareTokenSpend(
      baseTxData,
      { promptTokens: 100, completionTokens: 50 },
      mockPricing,
    );
    const dbOps = {
      insertMany: dbMethods.bulkInsertTransactions,
      updateBalance: dbMethods.updateBalance,
    };
    await bulkWriteTransactions({ user: testUserId, docs: entries }, dbOps);

    const txns = await findTransactions(testUserId);
    expect(txns).toHaveLength(2);

    const prompt = txns.find((tx) => tx.tokenType === 'prompt');
    const completion = txns.find((tx) => tx.tokenType === 'completion');
    expect(prompt!.tokenValue).toBe(-200);
    expect(prompt!.rate).toBe(2);
    expect(completion!.tokenValue).toBe(-100);
    expect(completion!.rate).toBe(2);

    const bal = await findBalance(testUserId);
    expect(bal!.tokenCredits).toBe(10000 + -200 + -100);
  });

  it('should prepare and write structured tokens with cache pricing', async () => {
    await createBalance(testUserId, 5000);
    (mockPricing.getMultiplier as jest.Mock).mockReturnValue(1);
    (mockPricing.getCacheMultiplier as jest.Mock).mockImplementation(({ cacheType }) => {
      if (cacheType === 'write') {
        return 3;
      }
      if (cacheType === 'read') {
        return 0.1;
      }
      return null;
    });

    const entries = prepareStructuredTokenSpend(
      baseTxData,
      { promptTokens: { input: 100, write: 50, read: 200 }, completionTokens: 80 },
      mockPricing,
    );
    const dbOps = {
      insertMany: dbMethods.bulkInsertTransactions,
      updateBalance: dbMethods.updateBalance,
    };
    await bulkWriteTransactions({ user: testUserId, docs: entries }, dbOps);

    const txns = await findTransactions(testUserId);
    expect(txns).toHaveLength(2);

    const prompt = txns.find((tx) => tx.tokenType === 'prompt');
    expect(prompt!.inputTokens).toBe(-100);
    expect(prompt!.writeTokens).toBe(-50);
    expect(prompt!.readTokens).toBe(-200);

    const bal = await findBalance(testUserId);
    expect(bal!.tokenCredits).toBeLessThan(5000);
  });
});
