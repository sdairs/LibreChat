import mongoose from 'mongoose';
import { and, asc, eq } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { TestDb } from '~/testing';
import type { TxData } from './transaction';

import { createTxMethods, tokenValues, premiumTokenValues, defaultRate } from './tx';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { matchModelName, findMatchingPattern } from './test-helpers';
import { createSpendTokensMethods } from './spendTokens';
import { createTransactionMethods } from './transaction';
import { balances, transactions } from '~/db/schema';
import { getInsertTenantId, newId, setDbForTests } from '~/db';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let spendTokens: ReturnType<typeof createSpendTokensMethods>['spendTokens'];
let spendStructuredTokens: ReturnType<typeof createSpendTokensMethods>['spendStructuredTokens'];
let createTransaction: ReturnType<typeof createTransactionMethods>['createTransaction'];
let createStructuredTransaction: ReturnType<
  typeof createTransactionMethods
>['createStructuredTransaction'];
let getMultiplier: ReturnType<typeof createTxMethods>['getMultiplier'];
let getCacheMultiplier: ReturnType<typeof createTxMethods>['getCacheMultiplier'];

/** Seeds a real (FK-satisfying) balance row for `userId`. */
async function createBalance(userId: string, tokenCredits: number): Promise<void> {
  await t.db.insert(balances).values({ userId, tokenCredits, tenantId: getInsertTenantId() });
}

/** Reads the single balance row for `userId` (or `undefined`). */
async function getBalanceRow(userId: string): Promise<typeof balances.$inferSelect | undefined> {
  const [row] = await t.db.select().from(balances).where(eq(balances.userId, userId)).limit(1);
  return row;
}

/** Queries ledger rows for a user, optionally scoped and ordered — the PG port of `Transaction.find`. */
async function findTxns(
  filter: { user?: string; model?: string; conversationId?: string; context?: string },
  orderBy?: 'tokenType' | 'createdAt',
): Promise<Array<typeof transactions.$inferSelect>> {
  const conditions: SQL[] = [];
  if (filter.user !== undefined) {
    conditions.push(eq(transactions.userId, filter.user));
  }
  if (filter.model !== undefined) {
    conditions.push(eq(transactions.model, filter.model));
  }
  if (filter.conversationId !== undefined) {
    conditions.push(eq(transactions.conversationId, filter.conversationId));
  }
  if (filter.context !== undefined) {
    conditions.push(eq(transactions.context, filter.context));
  }
  const base = t.db
    .select()
    .from(transactions)
    .where(conditions.length ? and(...conditions) : undefined);
  if (orderBy === 'tokenType') {
    return base.orderBy(asc(transactions.tokenType));
  }
  if (orderBy === 'createdAt') {
    return base.orderBy(asc(transactions.createdAt));
  }
  return base;
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);

  const txMethods = createTxMethods(mongoose, { matchModelName, findMatchingPattern });
  getMultiplier = txMethods.getMultiplier;
  getCacheMultiplier = txMethods.getCacheMultiplier;

  const transactionMethods = createTransactionMethods(mongoose, {
    getMultiplier: txMethods.getMultiplier,
    getCacheMultiplier: txMethods.getCacheMultiplier,
  });
  createTransaction = transactionMethods.createTransaction;
  createStructuredTransaction = transactionMethods.createStructuredTransaction;

  const spendMethods = createSpendTokensMethods(mongoose, {
    createTransaction: transactionMethods.createTransaction,
    createStructuredTransaction: transactionMethods.createStructuredTransaction,
  });
  spendTokens = spendMethods.spendTokens;
  spendStructuredTokens = spendMethods.spendStructuredTokens;
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('Regular Token Spending Tests', () => {
  test('Balance should decrease when spending tokens with spendTokens', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000; // $10.00
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    const tokenUsage = {
      promptTokens: 100,
      completionTokens: 50,
    };

    await spendTokens(txData, tokenUsage);

    const updatedBalance = await getBalanceRow(userId);
    const promptMultiplier = getMultiplier({ model, tokenType: 'prompt' });
    const completionMultiplier = getMultiplier({ model, tokenType: 'completion' });
    const expectedTotalCost = 100 * promptMultiplier + 50 * completionMultiplier;
    const expectedBalance = initialBalance - expectedTotalCost;

    expect(updatedBalance?.tokenCredits).toBeCloseTo(expectedBalance, 0);
  });

  test('spendTokens should handle zero completion tokens', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    const tokenUsage = {
      promptTokens: 100,
      completionTokens: 0,
    };

    await spendTokens(txData, tokenUsage);

    const updatedBalance = await getBalanceRow(userId);
    const promptMultiplier = getMultiplier({ model, tokenType: 'prompt' });
    const expectedCost = 100 * promptMultiplier;
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
  });

  test('spendTokens should handle undefined token counts', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    const tokenUsage = {};

    const result = await spendTokens(txData, tokenUsage);

    // No transaction should be created; spendTokens resolves with no value.
    expect(result).toBeUndefined();
    expect(await findTxns({ user: userId })).toHaveLength(0);
  });

  test('spendTokens should handle only prompt tokens', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    const tokenUsage = { promptTokens: 100 };

    await spendTokens(txData, tokenUsage);

    const updatedBalance = await getBalanceRow(userId);
    const promptMultiplier = getMultiplier({ model, tokenType: 'prompt' });
    const expectedCost = 100 * promptMultiplier;
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
  });

  test('spendTokens should not update balance when balance feature is disabled', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: false },
    };

    const tokenUsage = {
      promptTokens: 100,
      completionTokens: 50,
    };

    await spendTokens(txData, tokenUsage);

    const updatedBalance = await getBalanceRow(userId);
    expect(updatedBalance?.tokenCredits).toBe(initialBalance);
  });
});

describe('Structured Token Spending Tests', () => {
  test('Balance should decrease and rawAmount should be set when spending a large number of structured tokens', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 17613154.55; // $17.61
    await createBalance(userId, initialBalance);

    const model = 'claude-3-5-sonnet';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'message',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    const tokenUsage = {
      promptTokens: {
        input: 11,
        write: 140522,
        read: 0,
      },
      completionTokens: 5,
    };

    const promptMultiplier = getMultiplier({ model, tokenType: 'prompt' });
    const completionMultiplier = getMultiplier({ model, tokenType: 'completion' });
    const writeMultiplier = getCacheMultiplier({ model, cacheType: 'write' }) ?? promptMultiplier;
    const readMultiplier = getCacheMultiplier({ model, cacheType: 'read' }) ?? promptMultiplier;

    const result = await spendStructuredTokens(txData, tokenUsage);

    const expectedPromptCost =
      tokenUsage.promptTokens.input * promptMultiplier +
      tokenUsage.promptTokens.write * writeMultiplier +
      tokenUsage.promptTokens.read * readMultiplier;
    const expectedCompletionCost = tokenUsage.completionTokens * completionMultiplier;
    const expectedTotalCost = expectedPromptCost + expectedCompletionCost;
    const expectedBalance = initialBalance - expectedTotalCost;

    expect(result?.completion?.balance).toBeLessThan(initialBalance);
    const allowedDifference = 100;
    expect(Math.abs((result?.completion?.balance ?? 0) - expectedBalance)).toBeLessThan(
      allowedDifference,
    );
    const balanceDecrease = initialBalance - (result?.completion?.balance ?? 0);
    expect(balanceDecrease).toBeCloseTo(expectedTotalCost, 0);

    const expectedPromptTokenValue = -expectedPromptCost;
    const expectedCompletionTokenValue = -expectedCompletionCost;
    expect(result?.prompt?.prompt).toBeCloseTo(expectedPromptTokenValue, 1);
    expect(result?.completion?.completion).toBe(expectedCompletionTokenValue);
  });

  test('should handle zero completion tokens in structured spending', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 17613154.55;
    await createBalance(userId, initialBalance);

    const model = 'claude-3-5-sonnet';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'message',
      balance: { enabled: true },
    };

    const tokenUsage = {
      promptTokens: {
        input: 10,
        write: 100,
        read: 5,
      },
      completionTokens: 0,
    };

    const result = await spendStructuredTokens(txData, tokenUsage);

    expect(result.prompt).toBeDefined();
    expect(result.completion).toBeUndefined();
    expect(result?.prompt?.prompt).toBeLessThan(0);
  });

  test('should handle only prompt tokens in structured spending', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 17613154.55;
    await createBalance(userId, initialBalance);

    const model = 'claude-3-5-sonnet';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'message',
      balance: { enabled: true },
    };

    const tokenUsage = {
      promptTokens: {
        input: 10,
        write: 100,
        read: 5,
      },
    };

    const result = await spendStructuredTokens(txData, tokenUsage);

    expect(result.prompt).toBeDefined();
    expect(result.completion).toBeUndefined();
    expect(result?.prompt?.prompt).toBeLessThan(0);
  });

  test('should handle undefined token counts in structured spending', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 17613154.55;
    await createBalance(userId, initialBalance);

    const model = 'claude-3-5-sonnet';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'message',
      balance: { enabled: true },
    };

    const tokenUsage = {};

    const result = await spendStructuredTokens(txData, tokenUsage);

    expect(result).toEqual({
      prompt: undefined,
      completion: undefined,
    });
  });

  test('should handle incomplete context for completion tokens', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 17613154.55;
    await createBalance(userId, initialBalance);

    const model = 'claude-3-5-sonnet';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'incomplete',
      balance: { enabled: true },
    };

    const tokenUsage = {
      promptTokens: {
        input: 10,
        write: 100,
        read: 5,
      },
      completionTokens: 50,
    };

    const result = await spendStructuredTokens(txData, tokenUsage);

    // (Assuming a multiplier for completion of 15 and a cancel rate of 1.15 as noted in the original test.)
    expect(result?.completion?.completion).toBeCloseTo(-50 * 15 * 1.15, 0);
  });
});

describe('NaN Handling Tests', () => {
  test('should skip transaction creation when rawAmount is NaN', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData: TxData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      rawAmount: NaN,
      tokenType: 'prompt',
      balance: { enabled: true },
    };

    const result = await createTransaction(txData);

    // No transaction should be created and balance remains unchanged.
    expect(result).toBeUndefined();
    const balance = await getBalanceRow(userId);
    expect(balance?.tokenCredits).toBe(initialBalance);
  });
});

describe('Transactions Config Tests', () => {
  test('createTransaction should not save when transactions.enabled is false', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData: TxData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      rawAmount: -100,
      tokenType: 'prompt',
      transactions: { enabled: false },
    };

    const result = await createTransaction(txData);

    expect(result).toBeUndefined();
    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(0);
    const balance = await getBalanceRow(userId);
    expect(balance?.tokenCredits).toBe(initialBalance);
  });

  test('createTransaction should save when transactions.enabled is true', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData: TxData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      rawAmount: -100,
      tokenType: 'prompt',
      transactions: { enabled: true },
      balance: { enabled: true },
    };

    const result = await createTransaction(txData);

    expect(result).toBeDefined();
    expect(result?.balance).toBeLessThan(initialBalance);
    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(1);
    expect(txns[0].rawAmount).toBe(-100);
  });

  test('createTransaction should save when balance.enabled is true even if transactions config is missing', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData: TxData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      rawAmount: -100,
      tokenType: 'prompt',
      balance: { enabled: true },
      // No transactions config provided
    };

    const result = await createTransaction(txData);

    expect(result).toBeDefined();
    expect(result?.balance).toBeLessThan(initialBalance);
    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(1);
  });

  test('createTransaction should save transaction but not update balance when balance is disabled but transactions enabled', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-3.5-turbo';
    const txData: TxData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      rawAmount: -100,
      tokenType: 'prompt',
      transactions: { enabled: true },
      balance: { enabled: false },
    };

    const result = await createTransaction(txData);

    expect(result).toBeUndefined();
    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(1);
    expect(txns[0].rawAmount).toBe(-100);
    const balance = await getBalanceRow(userId);
    expect(balance?.tokenCredits).toBe(initialBalance);
  });

  test('createStructuredTransaction should not save when transactions.enabled is false', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'claude-3-5-sonnet';
    const txData: TxData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'message',
      tokenType: 'prompt',
      inputTokens: -10,
      writeTokens: -100,
      readTokens: -5,
      transactions: { enabled: false },
    };

    const result = await createStructuredTransaction(txData);

    expect(result).toBeUndefined();
    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(0);
    const balance = await getBalanceRow(userId);
    expect(balance?.tokenCredits).toBe(initialBalance);
  });

  test('createStructuredTransaction should save transaction but not update balance when balance is disabled but transactions enabled', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const model = 'claude-3-5-sonnet';
    const txData: TxData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'message',
      tokenType: 'prompt',
      inputTokens: -10,
      writeTokens: -100,
      readTokens: -5,
      transactions: { enabled: true },
      balance: { enabled: false },
    };

    const result = await createStructuredTransaction(txData);

    expect(result).toBeUndefined();
    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(1);
    expect(txns[0].inputTokens).toBe(-10);
    expect(txns[0].writeTokens).toBe(-100);
    expect(txns[0].readTokens).toBe(-5);
    const balance = await getBalanceRow(userId);
    expect(balance?.tokenCredits).toBe(initialBalance);
  });
});

describe('Partial endpointTokenConfig fallback', () => {
  const endpointTokenConfig = {
    'custom-model': { prompt: 1.5, completion: 4.5, read: 0.3 },
  };

  test('uses override rates for a listed model', () => {
    expect(getMultiplier({ model: 'custom-model', tokenType: 'prompt', endpointTokenConfig })).toBe(
      1.5,
    );
    expect(
      getCacheMultiplier({ model: 'custom-model', cacheType: 'read', endpointTokenConfig }),
    ).toBe(0.3);
  });

  test('falls back to standard tables for a model absent from the override', () => {
    const fallbackPrompt = getMultiplier({ model: 'gpt-4', tokenType: 'prompt' });
    expect(getMultiplier({ model: 'gpt-4', tokenType: 'prompt', endpointTokenConfig })).toBe(
      fallbackPrompt,
    );
    expect(getMultiplier({ model: 'gpt-4', tokenType: 'prompt', endpointTokenConfig })).not.toBe(
      defaultRate,
    );

    const fallbackCacheRead = getCacheMultiplier({ model: 'claude-3-5-sonnet', cacheType: 'read' });
    expect(
      getCacheMultiplier({ model: 'claude-3-5-sonnet', cacheType: 'read', endpointTokenConfig }),
    ).toBe(fallbackCacheRead);
  });
});

describe('calculateTokenValue Edge Cases', () => {
  test('should derive multiplier from model when valueKey is not provided', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gpt-4';
    const promptTokens = 1000;

    const result = await createTransaction({
      user: userId,
      conversationId: newId(),
      model,
      tokenType: 'prompt',
      rawAmount: -promptTokens,
      context: 'test',
      balance: { enabled: true },
    });

    const expectedRate = getMultiplier({ model, tokenType: 'prompt' });
    expect(result?.rate).toBe(expectedRate);

    const [tx] = await findTxns({ user: userId });
    expect(tx?.tokenValue).toBe(-promptTokens * expectedRate);
    expect(tx?.rate).toBe(expectedRate);
  });

  test('should derive valueKey and apply correct rate for an unknown model with tokenType', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    await createTransaction({
      user: userId,
      conversationId: newId(),
      model: 'some-unrecognized-model-xyz',
      tokenType: 'prompt',
      rawAmount: -500,
      context: 'test',
      balance: { enabled: true },
    });

    const [tx] = await findTxns({ user: userId });
    expect(tx?.rate).toBeDefined();
    expect(tx?.rate ?? 0).toBeGreaterThan(0);
    expect(tx?.tokenValue).toBe((tx?.rawAmount ?? 0) * (tx?.rate ?? 0));
  });

  test('should correctly apply model-derived multiplier without valueKey for completion', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'claude-opus-4-6';
    const completionTokens = 500;

    const result = await createTransaction({
      user: userId,
      conversationId: newId(),
      model,
      tokenType: 'completion',
      rawAmount: -completionTokens,
      context: 'test',
      balance: { enabled: true },
    });

    const expectedRate = getMultiplier({ model, tokenType: 'completion' });
    expect(expectedRate).toBe(tokenValues[model].completion);
    expect(result?.rate).toBe(expectedRate);

    const updatedBalance = await getBalanceRow(userId);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(
      initialBalance - completionTokens * expectedRate,
      0,
    );
  });
});

describe('Premium Token Pricing Integration Tests', () => {
  test('spendTokens should apply standard pricing when prompt tokens are below premium threshold', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gemini-3.1';
    const promptTokens = 100000;
    const completionTokens = 500;

    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    await spendTokens(txData, { promptTokens, completionTokens });

    const standardPromptRate = tokenValues[model].prompt;
    const standardCompletionRate = tokenValues[model].completion;
    const expectedCost =
      promptTokens * standardPromptRate + completionTokens * standardCompletionRate;

    const updatedBalance = await getBalanceRow(userId);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
  });

  test('spendTokens should apply premium pricing when prompt tokens exceed premium threshold', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gemini-3.1';
    const promptTokens = 250000;
    const completionTokens = 500;

    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    await spendTokens(txData, { promptTokens, completionTokens });

    const premiumPromptRate = premiumTokenValues[model].prompt;
    const premiumCompletionRate = premiumTokenValues[model].completion;
    const expectedCost =
      promptTokens * premiumPromptRate + completionTokens * premiumCompletionRate;

    const updatedBalance = await getBalanceRow(userId);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
  });

  test('spendTokens should apply standard pricing at exactly the premium threshold', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gemini-3.1';
    const promptTokens = premiumTokenValues[model].threshold;
    const completionTokens = 500;

    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    await spendTokens(txData, { promptTokens, completionTokens });

    const standardPromptRate = tokenValues[model].prompt;
    const standardCompletionRate = tokenValues[model].completion;
    const expectedCost =
      promptTokens * standardPromptRate + completionTokens * standardCompletionRate;

    const updatedBalance = await getBalanceRow(userId);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
  });

  test('spendStructuredTokens should apply premium pricing when total input tokens exceed threshold', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gemini-3.1';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'message',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    const tokenUsage = {
      promptTokens: {
        input: 200000,
        write: 10000,
        read: 5000,
      },
      completionTokens: 1000,
    };

    const totalInput =
      tokenUsage.promptTokens.input + tokenUsage.promptTokens.write + tokenUsage.promptTokens.read;

    await spendStructuredTokens(txData, tokenUsage);

    const premiumPromptRate = premiumTokenValues[model].prompt;
    const premiumCompletionRate = premiumTokenValues[model].completion;
    const promptMultiplier = getMultiplier({
      model,
      tokenType: 'prompt',
      inputTokenCount: totalInput,
    });
    const writeMultiplier = getCacheMultiplier({ model, cacheType: 'write' }) ?? promptMultiplier;
    const readMultiplier = getCacheMultiplier({ model, cacheType: 'read' }) ?? promptMultiplier;

    const expectedPromptCost =
      tokenUsage.promptTokens.input * premiumPromptRate +
      tokenUsage.promptTokens.write * writeMultiplier +
      tokenUsage.promptTokens.read * readMultiplier;
    const expectedCompletionCost = tokenUsage.completionTokens * premiumCompletionRate;
    const expectedTotalCost = expectedPromptCost + expectedCompletionCost;

    const updatedBalance = await getBalanceRow(userId);
    expect(totalInput).toBeGreaterThan(premiumTokenValues[model].threshold);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedTotalCost, 0);
  });

  test('spendStructuredTokens should apply standard pricing when total input tokens are below threshold', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gemini-3.1';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'message',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    const tokenUsage = {
      promptTokens: {
        input: 50000,
        write: 10000,
        read: 5000,
      },
      completionTokens: 1000,
    };

    const totalInput =
      tokenUsage.promptTokens.input + tokenUsage.promptTokens.write + tokenUsage.promptTokens.read;

    await spendStructuredTokens(txData, tokenUsage);

    const standardPromptRate = tokenValues[model].prompt;
    const standardCompletionRate = tokenValues[model].completion;
    const promptMultiplier = getMultiplier({
      model,
      tokenType: 'prompt',
      inputTokenCount: totalInput,
    });
    const writeMultiplier = getCacheMultiplier({ model, cacheType: 'write' }) ?? promptMultiplier;
    const readMultiplier = getCacheMultiplier({ model, cacheType: 'read' }) ?? promptMultiplier;

    const expectedPromptCost =
      tokenUsage.promptTokens.input * standardPromptRate +
      tokenUsage.promptTokens.write * writeMultiplier +
      tokenUsage.promptTokens.read * readMultiplier;
    const expectedCompletionCost = tokenUsage.completionTokens * standardCompletionRate;
    const expectedTotalCost = expectedPromptCost + expectedCompletionCost;

    const updatedBalance = await getBalanceRow(userId);
    expect(totalInput).toBeLessThanOrEqual(premiumTokenValues[model].threshold);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedTotalCost, 0);
  });

  test('spendTokens should apply standard pricing for gemini-3.1-pro-preview below threshold', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gemini-3.1-pro-preview';
    const promptTokens = 100000;
    const completionTokens = 500;

    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    await spendTokens(txData, { promptTokens, completionTokens });

    const standardPromptRate = tokenValues['gemini-3.1'].prompt;
    const standardCompletionRate = tokenValues['gemini-3.1'].completion;
    const expectedCost =
      promptTokens * standardPromptRate + completionTokens * standardCompletionRate;

    const updatedBalance = await getBalanceRow(userId);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
  });

  test('spendTokens should apply premium pricing for gemini-3.1-pro-preview above threshold', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gemini-3.1-pro-preview';
    const promptTokens = 250000;
    const completionTokens = 500;

    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    await spendTokens(txData, { promptTokens, completionTokens });

    const premiumPromptRate = premiumTokenValues['gemini-3.1'].prompt;
    const premiumCompletionRate = premiumTokenValues['gemini-3.1'].completion;
    const expectedCost =
      promptTokens * premiumPromptRate + completionTokens * premiumCompletionRate;

    const updatedBalance = await getBalanceRow(userId);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
  });

  test('spendTokens should apply standard pricing for gemini-3.1-pro-preview at exactly the threshold', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gemini-3.1-pro-preview';
    const promptTokens = premiumTokenValues['gemini-3.1'].threshold;
    const completionTokens = 500;

    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    await spendTokens(txData, { promptTokens, completionTokens });

    const standardPromptRate = tokenValues['gemini-3.1'].prompt;
    const standardCompletionRate = tokenValues['gemini-3.1'].completion;
    const expectedCost =
      promptTokens * standardPromptRate + completionTokens * standardCompletionRate;

    const updatedBalance = await getBalanceRow(userId);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
  });

  test('spendStructuredTokens should apply premium pricing for gemini-3.1 when total input exceeds threshold', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'gemini-3.1-pro-preview';
    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'message',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    const tokenUsage = {
      promptTokens: {
        input: 200000,
        write: 10000,
        read: 5000,
      },
      completionTokens: 1000,
    };

    const totalInput =
      tokenUsage.promptTokens.input + tokenUsage.promptTokens.write + tokenUsage.promptTokens.read;

    await spendStructuredTokens(txData, tokenUsage);

    const premiumPromptRate = premiumTokenValues['gemini-3.1'].prompt;
    const premiumCompletionRate = premiumTokenValues['gemini-3.1'].completion;
    const promptMultiplier = getMultiplier({
      model,
      tokenType: 'prompt',
      inputTokenCount: totalInput,
    });
    const writeMultiplier = getCacheMultiplier({ model, cacheType: 'write' }) ?? promptMultiplier;
    const readMultiplier = getCacheMultiplier({ model, cacheType: 'read' }) ?? promptMultiplier;

    const expectedPromptCost =
      tokenUsage.promptTokens.input * premiumPromptRate +
      tokenUsage.promptTokens.write * writeMultiplier +
      tokenUsage.promptTokens.read * readMultiplier;
    const expectedCompletionCost = tokenUsage.completionTokens * premiumCompletionRate;
    const expectedTotalCost = expectedPromptCost + expectedCompletionCost;

    const updatedBalance = await getBalanceRow(userId);
    expect(totalInput).toBeGreaterThan(premiumTokenValues['gemini-3.1'].threshold);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedTotalCost, 0);
  });

  test('non-premium models should not be affected by inputTokenCount regardless of prompt size', async () => {
    const userId = await seedUser(t.db);
    const initialBalance = 100000000;
    await createBalance(userId, initialBalance);

    const model = 'claude-opus-4-6';
    const promptTokens = 300000;
    const completionTokens = 500;

    const txData = {
      user: userId,
      conversationId: newId(),
      model,
      context: 'test',
      endpointTokenConfig: null,
      balance: { enabled: true },
    };

    await spendTokens(txData, { promptTokens, completionTokens });

    const standardPromptRate = getMultiplier({ model, tokenType: 'prompt' });
    const standardCompletionRate = getMultiplier({ model, tokenType: 'completion' });
    const expectedCost =
      promptTokens * standardPromptRate + completionTokens * standardCompletionRate;

    const updatedBalance = await getBalanceRow(userId);
    expect(updatedBalance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
  });
});
