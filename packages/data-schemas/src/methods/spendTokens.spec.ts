import mongoose from 'mongoose';
import { and, asc, eq } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { TestDb } from '~/testing';

import { createTxMethods, tokenValues, premiumTokenValues } from './tx';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { matchModelName, findMatchingPattern } from './test-helpers';
import { createTransactionMethods } from './transaction';
import { createSpendTokensMethods } from './spendTokens';
import { balances, transactions } from '~/db/schema';
import { getInsertTenantId, newId, setDbForTests } from '~/db';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

type TokenType = 'prompt' | 'completion' | 'credits';

let t: TestDb;
let spendTokens: ReturnType<typeof createSpendTokensMethods>['spendTokens'];
let spendStructuredTokens: ReturnType<typeof createSpendTokensMethods>['spendStructuredTokens'];
let createTransaction: ReturnType<typeof createTransactionMethods>['createTransaction'];
let createAutoRefillTransaction: ReturnType<
  typeof createTransactionMethods
>['createAutoRefillTransaction'];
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

describe('spendTokens', () => {
  let userId: string;

  beforeAll(async () => {
    t = await createTestDb();
    setDbForTests(t.app);

    const txMethods = createTxMethods(mongoose, { matchModelName, findMatchingPattern });
    getCacheMultiplier = txMethods.getCacheMultiplier;

    const transactionMethods = createTransactionMethods(mongoose, {
      getMultiplier: txMethods.getMultiplier,
      getCacheMultiplier: txMethods.getCacheMultiplier,
    });
    createTransaction = transactionMethods.createTransaction;
    createAutoRefillTransaction = transactionMethods.createAutoRefillTransaction;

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
    userId = await seedUser(t.db);
  });

  it('should create transactions for both prompt and completion tokens', async () => {
    await createBalance(userId, 10000);

    const txData = {
      user: userId,
      conversationId: newId(),
      model: 'gpt-3.5-turbo',
      context: 'test',
      balance: { enabled: true },
    };
    const tokenUsage = {
      promptTokens: 100,
      completionTokens: 50,
    };

    await spendTokens(txData, tokenUsage);

    const txns = await findTxns({ user: userId }, 'tokenType');
    expect(txns).toHaveLength(2);

    expect(txns[0].tokenType).toBe('completion');
    expect(txns[0].rawAmount).toBe(-50);

    expect(txns[1].tokenType).toBe('prompt');
    expect(txns[1].rawAmount).toBe(-100);

    const balance = await getBalanceRow(userId);
    expect(balance).toBeDefined();
    expect(balance!.tokenCredits).toBeLessThan(10000);
  });

  it('should handle zero completion tokens', async () => {
    await createBalance(userId, 10000);

    const txData = {
      user: userId,
      conversationId: newId(),
      model: 'gpt-3.5-turbo',
      context: 'test',
      balance: { enabled: true },
    };
    const tokenUsage = {
      promptTokens: 100,
      completionTokens: 0,
    };

    await spendTokens(txData, tokenUsage);

    const txns = await findTxns({ user: userId }, 'tokenType');
    expect(txns).toHaveLength(2);

    expect(txns[0].tokenType).toBe('completion');
    // In JavaScript -0 and 0 are different but functionally equivalent; Math.abs handles both.
    expect(Math.abs(txns[0].rawAmount!)).toBe(0);

    expect(txns[1].tokenType).toBe('prompt');
    expect(txns[1].rawAmount).toBe(-100);
  });

  it('should handle undefined token counts', async () => {
    const txData = {
      user: userId,
      conversationId: newId(),
      model: 'gpt-3.5-turbo',
      context: 'test',
      balance: { enabled: true },
    };
    const tokenUsage = {};

    await spendTokens(txData, tokenUsage);

    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(0);
  });

  it('should not update balance when the balance feature is disabled', async () => {
    await createBalance(userId, 10000);

    const txData = {
      user: userId,
      conversationId: newId(),
      model: 'gpt-3.5-turbo',
      context: 'test',
      balance: { enabled: false },
    };
    const tokenUsage = {
      promptTokens: 100,
      completionTokens: 50,
    };

    await spendTokens(txData, tokenUsage);

    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(2);

    const balance = await getBalanceRow(userId);
    expect(balance!.tokenCredits).toBe(10000);
  });

  it('should not allow balance to go below zero when spending tokens', async () => {
    await createBalance(userId, 5000);

    const txData = {
      user: userId,
      conversationId: newId(),
      model: 'gpt-4', // Using a more expensive model
      context: 'test',
      balance: { enabled: true },
    };

    // Spending more tokens than the user has balance for
    const tokenUsage = {
      promptTokens: 1000,
      completionTokens: 500,
    };

    await spendTokens(txData, tokenUsage);

    const txns = await findTxns({ user: userId }, 'tokenType');
    expect(txns).toHaveLength(2);

    // The GREATEST(0, ...) clamp keeps the balance at exactly 0, never negative.
    const balance = await getBalanceRow(userId);
    expect(balance).toBeDefined();
    expect(balance!.tokenCredits).toBe(0);

    // Replaying the two spends against a zeroed balance still clamps at 0.
    const transactionResults = await Promise.all(
      txns.map((tx) =>
        createTransaction({
          ...txData,
          tokenType: tx.tokenType as TokenType,
          rawAmount: tx.rawAmount ?? undefined,
        }),
      ),
    );

    expect(transactionResults[1]).toEqual(
      expect.objectContaining({
        balance: 0,
      }),
    );
  });

  it('should handle multiple transactions in sequence with low balance and not increase balance', async () => {
    // Regression guard: the balance must never rebound above 0 after being spent down.
    await createBalance(userId, 100);

    const txData1 = {
      user: userId,
      conversationId: newId(),
      model: 'gpt-4',
      context: 'test',
      balance: { enabled: true },
    };

    const tokenUsage1 = {
      promptTokens: 100,
      completionTokens: 50,
    };

    await spendTokens(txData1, tokenUsage1);

    let balance = await getBalanceRow(userId);
    expect(balance!.tokenCredits).toBe(0);

    const txData2 = {
      user: userId,
      conversationId: newId(),
      model: 'gpt-4',
      context: 'test',
      balance: { enabled: true },
    };

    const tokenUsage2 = {
      promptTokens: 200,
      completionTokens: 100,
    };

    await spendTokens(txData2, tokenUsage2);

    balance = await getBalanceRow(userId);
    expect(balance!.tokenCredits).toBe(0);

    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(4); // 2 transactions (prompt+completion) for each call

    const directResult = await createTransaction({
      user: userId,
      conversationId: newId(),
      model: 'gpt-4',
      tokenType: 'completion',
      rawAmount: -100,
      context: 'test',
      balance: { enabled: true },
    });

    // The completion value should never be positive.
    expect(directResult!.completion).not.toBeGreaterThan(0);
  });

  it('should ensure tokenValue is always negative for spending tokens', async () => {
    await createBalance(userId, 10000);

    const models = ['gpt-3.5-turbo', 'gpt-4', 'claude-3-5-sonnet'];

    for (const model of models) {
      const txData = {
        user: userId,
        conversationId: newId(),
        model,
        context: 'test',
        balance: { enabled: true },
      };

      const tokenUsage = {
        promptTokens: 100,
        completionTokens: 50,
      };

      await spendTokens(txData, tokenUsage);

      const txns = await findTxns({ user: userId, model });

      txns.forEach((tx) => {
        expect(tx.tokenValue).toBeLessThan(0);
      });
    }
  });

  it('should handle structured transactions in sequence with low balance', async () => {
    await createBalance(userId, 100);

    const txData1 = {
      user: userId,
      conversationId: newId(),
      model: 'claude-3-5-sonnet',
      context: 'test',
      balance: { enabled: true },
    };

    const tokenUsage1 = {
      promptTokens: {
        input: 10,
        write: 100,
        read: 5,
      },
      completionTokens: 50,
    };

    await spendStructuredTokens(txData1, tokenUsage1);

    let balance = await getBalanceRow(userId);
    expect(balance!.tokenCredits).toBe(0);

    const txData2 = {
      user: userId,
      conversationId: newId(),
      model: 'claude-3-5-sonnet',
      context: 'test',
      balance: { enabled: true },
    };

    const tokenUsage2 = {
      promptTokens: {
        input: 20,
        write: 200,
        read: 10,
      },
      completionTokens: 100,
    };

    await spendStructuredTokens(txData2, tokenUsage2);

    balance = await getBalanceRow(userId);
    expect(balance!.tokenCredits).toBe(0);

    const txns = await findTxns({ user: userId });
    expect(txns).toHaveLength(4); // 2 transactions (prompt+completion) for each call
  });

  it('should not allow balance to go below zero when spending structured tokens', async () => {
    await createBalance(userId, 5000);

    const txData = {
      user: userId,
      conversationId: newId(),
      model: 'claude-3-5-sonnet', // Using a model that supports structured tokens
      context: 'test',
      balance: { enabled: true },
    };

    // Spending more tokens than the user has balance for
    const tokenUsage = {
      promptTokens: {
        input: 100,
        write: 1000,
        read: 50,
      },
      completionTokens: 500,
    };

    const result = await spendStructuredTokens(txData, tokenUsage);

    const txns = await findTxns({ user: userId }, 'tokenType');
    expect(txns).toHaveLength(2);

    // The GREATEST(0, ...) clamp keeps the balance at exactly 0, never negative.
    const balance = await getBalanceRow(userId);
    expect(balance).toBeDefined();
    expect(balance!.tokenCredits).toBe(0);

    expect(result).toEqual({
      prompt: expect.objectContaining({
        user: userId,
        balance: expect.any(Number),
      }),
      completion: expect.objectContaining({
        user: userId,
        balance: 0, // Final balance should be 0
      }),
    });
  });

  it('should handle multiple concurrent transactions correctly with a high balance', async () => {
    // Atomicity guard (was CAS-retry): concurrent ledger+balance writes must not lose updates.
    const initialBalance = 10000000;
    await createBalance(userId, initialBalance);

    const conversationId = newId();
    const context = 'message';
    const model = 'gpt-4';

    const amount = 50;
    const collectedUsage = Array.from({ length: amount }, (_, i) => ({
      model,
      input_tokens: 100 + i * 10,
      output_tokens: 50 + i * 5,
      input_token_details: {
        cache_creation: i % 2 === 0 ? 20 : 0,
        cache_read: i % 3 === 0 ? 10 : 0,
      },
    }));

    const promises: Promise<unknown>[] = [];

    for (let i = 0; i < collectedUsage.length; i++) {
      const usage = collectedUsage[i];
      if (!usage) {
        continue;
      }

      const cache_creation = Number(usage.input_token_details?.cache_creation) || 0;
      const cache_read = Number(usage.input_token_details?.cache_read) || 0;

      const txMetadata = {
        context,
        conversationId,
        user: userId,
        model: usage.model,
        balance: { enabled: true },
      };

      const promptTokens = usage.input_tokens;
      const completionTokens = usage.output_tokens;

      if (cache_creation === 0 && cache_read === 0) {
        promises.push(
          spendTokens(txMetadata, {
            promptTokens,
            completionTokens,
          }),
        );
      } else {
        promises.push(
          spendStructuredTokens(txMetadata, {
            promptTokens: {
              input: promptTokens,
              write: cache_creation,
              read: cache_read,
            },
            completionTokens,
          }),
        );
      }
    }

    await Promise.all(promises);

    const finalBalance = await getBalanceRow(userId);
    expect(finalBalance).toBeDefined();

    const txns = await findTxns({ user: userId, conversationId });
    expect(txns.length).toBeGreaterThanOrEqual(collectedUsage.length);

    let totalTokenValue = 0;
    txns.forEach((tx) => {
      totalTokenValue += tx.tokenValue!;
    });

    const actualSpend = initialBalance - finalBalance!.tokenCredits;

    // 1. The balance was reduced (tokens were spent).
    expect(finalBalance!.tokenCredits).toBeLessThan(initialBalance);
    // 2. The total token value from transactions matches the actual spend (no lost updates).
    expect(Math.abs(totalTokenValue)).toBeCloseTo(actualSpend, -3);
  });

  it('should handle multiple concurrent balance increases correctly', async () => {
    // Atomicity guard (was CAS-retry): concurrent refills must sum without lost updates.
    const initialBalance = 0;
    await createBalance(userId, initialBalance);

    const numberOfRefills = 25;
    const refillAmount = 1000;

    const promises: Array<ReturnType<typeof createAutoRefillTransaction>> = [];
    for (let i = 0; i < numberOfRefills; i++) {
      promises.push(
        createAutoRefillTransaction({
          user: userId,
          tokenType: 'credits',
          context: 'concurrent-refill-test',
          rawAmount: refillAmount,
          balance: { enabled: true },
        }),
      );
    }

    const results = await Promise.all(promises);

    const finalBalance = await getBalanceRow(userId);
    expect(finalBalance).toBeDefined();

    const expectedFinalBalance = initialBalance + numberOfRefills * refillAmount;
    expect(finalBalance!.tokenCredits).toBeCloseTo(expectedFinalBalance, 0);

    const txns = await findTxns({ user: userId, context: 'concurrent-refill-test' });
    expect(txns.length).toBe(numberOfRefills);

    const totalIncrementReported = results.reduce(
      (sum, result) => sum + (result?.transaction?.rawAmount ?? 0),
      0,
    );
    expect(totalIncrementReported).toBe(expectedFinalBalance - initialBalance);

    let totalRawAmountFromDb = 0;
    txns.forEach((tx) => {
      totalRawAmountFromDb += tx.rawAmount!;
    });
    expect(totalRawAmountFromDb).toBeCloseTo(expectedFinalBalance - initialBalance, 0);
  });

  it('should create structured transactions for both prompt and completion tokens', async () => {
    await createBalance(userId, 10000);

    const txData = {
      user: userId,
      conversationId: newId(),
      model: 'claude-3-5-sonnet',
      context: 'test',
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

    const txns = await findTxns({ user: userId }, 'tokenType');
    expect(txns).toHaveLength(2);

    expect(txns[0].tokenType).toBe('completion');
    expect(txns[0].rawAmount).toBe(-50);

    expect(txns[1].tokenType).toBe('prompt');
    expect(txns[1].inputTokens).toBe(-10);
    expect(txns[1].writeTokens).toBe(-100);
    expect(txns[1].readTokens).toBe(-5);

    expect(result).toEqual({
      prompt: expect.objectContaining({
        user: userId,
        prompt: expect.any(Number),
      }),
      completion: expect.objectContaining({
        user: userId,
        completion: expect.any(Number),
      }),
    });

    const balance = await getBalanceRow(userId);
    expect(balance).toBeDefined();
    expect(balance!.tokenCredits).toBeLessThan(10000);
  });

  describe('premium token pricing', () => {
    it('should charge standard rates for gemini-3.1 when prompt tokens are below threshold', async () => {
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
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens, completionTokens });

      const expectedCost =
        promptTokens * tokenValues[model].prompt + completionTokens * tokenValues[model].completion;

      const balance = await getBalanceRow(userId);
      expect(balance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
    });

    it('should charge standard rates for claude-opus-4-6 when prompt tokens exceed the former premium threshold', async () => {
      const initialBalance = 100000000;
      await createBalance(userId, initialBalance);

      const model = 'claude-opus-4-6';
      const promptTokens = 250000;
      const completionTokens = 500;

      const txData = {
        user: userId,
        conversationId: newId(),
        model,
        context: 'test',
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens, completionTokens });

      const expectedCost =
        promptTokens * tokenValues[model].prompt + completionTokens * tokenValues[model].completion;

      const balance = await getBalanceRow(userId);
      expect(balance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
    });

    it('should charge standard rates for Claude structured tokens above the former premium threshold', async () => {
      const initialBalance = 100000000;
      await createBalance(userId, initialBalance);

      const model = 'claude-opus-4-6';
      const txData = {
        user: userId,
        conversationId: newId(),
        model,
        context: 'test',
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

      const result = await spendStructuredTokens(txData, tokenUsage);

      const standardPromptRate = tokenValues[model].prompt;
      const standardCompletionRate = tokenValues[model].completion;
      const writeRate = getCacheMultiplier({ model, cacheType: 'write' });
      const readRate = getCacheMultiplier({ model, cacheType: 'read' });

      const expectedPromptCost =
        tokenUsage.promptTokens.input * standardPromptRate +
        tokenUsage.promptTokens.write * (writeRate ?? 0) +
        tokenUsage.promptTokens.read * (readRate ?? 0);
      const expectedCompletionCost = tokenUsage.completionTokens * standardCompletionRate;

      expect(result).not.toBeNull();
      expect(result!.prompt!.prompt).toBeCloseTo(-expectedPromptCost, 0);
      expect(result!.completion!.completion).toBeCloseTo(-expectedCompletionCost, 0);
    });

    it('should charge standard rates for structured tokens when below threshold', async () => {
      const initialBalance = 100000000;
      await createBalance(userId, initialBalance);

      const model = 'gemini-3.1';
      const txData = {
        user: userId,
        conversationId: newId(),
        model,
        context: 'test',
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

      const result = await spendStructuredTokens(txData, tokenUsage);

      const standardPromptRate = tokenValues[model].prompt;
      const standardCompletionRate = tokenValues[model].completion;
      const writeRate = getCacheMultiplier({ model, cacheType: 'write' });
      const readRate = getCacheMultiplier({ model, cacheType: 'read' });

      const expectedPromptCost =
        tokenUsage.promptTokens.input * standardPromptRate +
        tokenUsage.promptTokens.write * (writeRate ?? 0) +
        tokenUsage.promptTokens.read * (readRate ?? 0);
      const expectedCompletionCost = tokenUsage.completionTokens * standardCompletionRate;

      expect(result).not.toBeNull();
      expect(result!.prompt!.prompt).toBeCloseTo(-expectedPromptCost, 0);
      expect(result!.completion!.completion).toBeCloseTo(-expectedCompletionCost, 0);
    });

    it('should charge standard rates for gemini-3.1-pro-preview when prompt tokens are below threshold', async () => {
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
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens, completionTokens });

      const expectedCost =
        promptTokens * tokenValues['gemini-3.1'].prompt +
        completionTokens * tokenValues['gemini-3.1'].completion;

      const balance = await getBalanceRow(userId);
      expect(balance!.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
    });

    it('should charge premium rates for gemini-3.1-pro-preview when prompt tokens exceed threshold', async () => {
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
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens, completionTokens });

      const expectedCost =
        promptTokens * premiumTokenValues['gemini-3.1'].prompt +
        completionTokens * premiumTokenValues['gemini-3.1'].completion;

      const balance = await getBalanceRow(userId);
      expect(balance!.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
    });

    it('should charge premium rates for gemini-3.1-pro-preview-customtools when prompt tokens exceed threshold', async () => {
      const initialBalance = 100000000;
      await createBalance(userId, initialBalance);

      const model = 'gemini-3.1-pro-preview-customtools';
      const promptTokens = 250000;
      const completionTokens = 500;

      const txData = {
        user: userId,
        conversationId: newId(),
        model,
        context: 'test',
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens, completionTokens });

      const expectedCost =
        promptTokens * premiumTokenValues['gemini-3.1'].prompt +
        completionTokens * premiumTokenValues['gemini-3.1'].completion;

      const balance = await getBalanceRow(userId);
      expect(balance!.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
    });

    it('should charge premium rates for structured gemini-3.1 tokens when total input exceeds threshold', async () => {
      const initialBalance = 100000000;
      await createBalance(userId, initialBalance);

      const model = 'gemini-3.1-pro-preview';
      const txData = {
        user: userId,
        conversationId: newId(),
        model,
        context: 'test',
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

      const result = await spendStructuredTokens(txData, tokenUsage);

      const premiumPromptRate = premiumTokenValues['gemini-3.1'].prompt;
      const premiumCompletionRate = premiumTokenValues['gemini-3.1'].completion;
      const writeRate = getCacheMultiplier({ model, cacheType: 'write' });
      const readRate = getCacheMultiplier({ model, cacheType: 'read' });

      const expectedPromptCost =
        tokenUsage.promptTokens.input * premiumPromptRate +
        tokenUsage.promptTokens.write * writeRate! +
        tokenUsage.promptTokens.read * readRate!;
      const expectedCompletionCost = tokenUsage.completionTokens * premiumCompletionRate;

      expect(result).not.toBeNull();
      expect(result!.prompt!.prompt).toBeCloseTo(-expectedPromptCost, 0);
      expect(result!.completion!.completion).toBeCloseTo(-expectedCompletionCost, 0);
    });

    it('should not apply premium pricing to non-premium models regardless of prompt size', async () => {
      const initialBalance = 100000000;
      await createBalance(userId, initialBalance);

      const model = 'claude-opus-4-5';
      const promptTokens = 300000;
      const completionTokens = 500;

      const txData = {
        user: userId,
        conversationId: newId(),
        model,
        context: 'test',
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens, completionTokens });

      const expectedCost =
        promptTokens * tokenValues[model].prompt + completionTokens * tokenValues[model].completion;

      const balance = await getBalanceRow(userId);
      expect(balance?.tokenCredits).toBeCloseTo(initialBalance - expectedCost, 0);
    });
  });

  describe('inputTokenCount Normalization', () => {
    it('should normalize negative promptTokens to zero for inputTokenCount', async () => {
      await createBalance(userId, 100000000);

      const txData = {
        user: userId,
        conversationId: newId(),
        model: 'claude-opus-4-6',
        context: 'test',
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens: -500, completionTokens: 100 });

      const txns = await findTxns({ user: userId }, 'tokenType');

      const completionTx = txns.find((tx) => tx.tokenType === 'completion');
      const promptTx = txns.find((tx) => tx.tokenType === 'prompt');

      expect(Math.abs(promptTx?.rawAmount ?? 0)).toBe(0);
      expect(completionTx?.rawAmount).toBe(-100);

      const standardCompletionRate = tokenValues['claude-opus-4-6'].completion;
      expect(completionTx?.rate).toBe(standardCompletionRate);
    });

    it('should use normalized inputTokenCount for premium threshold check on completion', async () => {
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
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens, completionTokens });

      const txns = await findTxns({ user: userId }, 'tokenType');
      const completionTx = txns.find((tx) => tx.tokenType === 'completion');
      const promptTx = txns.find((tx) => tx.tokenType === 'prompt');

      const premiumPromptRate = premiumTokenValues[model].prompt;
      const premiumCompletionRate = premiumTokenValues[model].completion;
      expect(promptTx?.rate).toBe(premiumPromptRate);
      expect(completionTx?.rate).toBe(premiumCompletionRate);
    });

    it('should keep inputTokenCount as zero when promptTokens is zero', async () => {
      await createBalance(userId, 100000000);

      const txData = {
        user: userId,
        conversationId: newId(),
        model: 'claude-opus-4-6',
        context: 'test',
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens: 0, completionTokens: 100 });

      const txns = await findTxns({ user: userId }, 'tokenType');
      const completionTx = txns.find((tx) => tx.tokenType === 'completion');
      const promptTx = txns.find((tx) => tx.tokenType === 'prompt');

      expect(Math.abs(promptTx?.rawAmount ?? 0)).toBe(0);

      const standardCompletionRate = tokenValues['claude-opus-4-6'].completion;
      expect(completionTx?.rate).toBe(standardCompletionRate);
    });

    it('should not trigger premium pricing with negative promptTokens on premium model', async () => {
      const initialBalance = 100000000;
      await createBalance(userId, initialBalance);

      const model = 'gemini-3.1';
      const txData = {
        user: userId,
        conversationId: newId(),
        model,
        context: 'test',
        balance: { enabled: true },
      };

      await spendTokens(txData, { promptTokens: -300000, completionTokens: 500 });

      const txns = await findTxns({ user: userId }, 'tokenType');
      const completionTx = txns.find((tx) => tx.tokenType === 'completion');

      const standardCompletionRate = tokenValues[model].completion;
      expect(completionTx?.rate).toBe(standardCompletionRate);
    });

    it('should normalize negative structured token values to zero in spendStructuredTokens', async () => {
      const initialBalance = 100000000;
      await createBalance(userId, initialBalance);

      const model = 'claude-opus-4-6';
      const conversationId = newId();
      const txData = {
        user: userId,
        conversationId,
        model,
        context: 'test',
        balance: { enabled: true },
      };

      const tokenUsage = {
        promptTokens: { input: -100, write: 50, read: -30 },
        completionTokens: -200,
      };

      await spendStructuredTokens(txData, tokenUsage);

      const txns = await findTxns({ user: userId, conversationId }, 'tokenType');

      const completionTx = txns.find((tx) => tx.tokenType === 'completion');
      const promptTx = txns.find((tx) => tx.tokenType === 'prompt');

      expect(Math.abs(promptTx?.inputTokens ?? 0)).toBe(0);
      expect(promptTx?.writeTokens).toBe(-50);
      expect(Math.abs(promptTx?.readTokens ?? 0)).toBe(0);

      expect(Math.abs(completionTx?.rawAmount ?? 0)).toBe(0);

      const standardRate = tokenValues[model].completion;
      expect(completionTx?.rate).toBe(standardRate);
    });
  });
});
