import { and, eq, sql } from 'drizzle-orm';

import type { Types } from 'mongoose';
import type { DeleteResultSummary, IBalance, IBalanceUpdate, TransactionData } from '~/types';
import type { ITransaction } from '~/schema/transaction';
import type { DbClient } from '~/db';

import { getDb, getInsertTenantId, inTransaction, stripNulls } from '~/db';
import { balances, transactions } from '~/db/schema';
import logger from '~/config/winston';

/** Filter for querying a user's transactions. */
export interface TransactionQueryFilter {
  user?: string;
  context?: string;
  conversationId?: string;
}

/** Filter for deleting transaction ledger rows. */
export interface TransactionDeleteFilter {
  user?: string;
}

/** Filter for deleting balance rows. */
export interface BalanceDeleteFilter {
  user?: string | Types.ObjectId;
}

const cancelRate = 1.15;

type MultiplierParams = {
  model?: string;
  valueKey?: string;
  tokenType?: 'prompt' | 'completion';
  inputTokenCount?: number;
  endpointTokenConfig?: Record<string, Record<string, number>>;
};

type CacheMultiplierParams = {
  cacheType?: 'write' | 'read';
  model?: string;
  endpointTokenConfig?: Record<string, Record<string, number>>;
  inputTokenCount?: number;
};

/** Fields read/written by the internal token value calculators */
interface InternalTxDoc {
  valueKey?: string;
  tokenType?: 'prompt' | 'completion' | 'credits';
  model?: string;
  endpointTokenConfig?: Record<string, Record<string, number>> | null;
  inputTokenCount?: number;
  rawAmount?: number;
  context?: string;
  rate?: number;
  tokenValue?: number;
  rateDetail?: Record<string, number>;
  inputTokens?: number;
  writeTokens?: number;
  readTokens?: number;
}

/** Input data for creating a transaction */
export interface TxData {
  user: string | Types.ObjectId;
  conversationId?: string;
  model?: string;
  context?: string;
  tokenType?: 'prompt' | 'completion' | 'credits';
  rawAmount?: number;
  valueKey?: string;
  endpointTokenConfig?: Record<string, Record<string, number>> | null;
  inputTokenCount?: number;
  inputTokens?: number;
  writeTokens?: number;
  readTokens?: number;
  balance?: { enabled?: boolean };
  transactions?: { enabled?: boolean };
}

/** Return value from a successful transaction that also updates the balance */
export interface TransactionResult {
  rate: number;
  user: string;
  balance: number;
  prompt?: number;
  completion?: number;
  credits?: number;
}

type TransactionRow = typeof transactions.$inferSelect;
type BalanceRow = typeof balances.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape here and
 * presented as the P0 client-contract type (a mongoose `Document` subtype at the type level; a
 * plain object with string ids at runtime, which is exactly what the frozen surface consumers read).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `transactions` row to the lean `ITransaction` read contract (`_id` string, `user` ref). */
function toTransactionDoc(row: TransactionRow): ITransaction {
  return toLean<ITransaction>(
    stripNulls({
      _id: row.id,
      user: row.userId,
      conversationId: row.conversationId,
      tokenType: row.tokenType,
      model: row.model,
      context: row.context,
      valueKey: row.valueKey,
      rate: row.rate,
      rawAmount: row.rawAmount,
      tokenValue: row.tokenValue,
      inputTokens: row.inputTokens,
      writeTokens: row.writeTokens,
      readTokens: row.readTokens,
      messageId: row.messageId,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Maps a `balances` row to the lean `IBalance` read contract. */
function toBalanceDoc(row: BalanceRow): IBalance {
  return toLean<IBalance>({
    _id: row.id,
    user: row.userId,
    tokenCredits: row.tokenCredits,
    autoRefillEnabled: row.autoRefillEnabled,
    refillIntervalValue: row.refillIntervalValue,
    refillIntervalUnit: row.refillIntervalUnit,
    lastRefill: row.lastRefill,
    refillAmount: row.refillAmount,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Partitions an {@link IBalanceUpdate} into the balance columns it sets (skips absent fields). */
function mapBalanceUpdateColumns(fields?: IBalanceUpdate): Partial<typeof balances.$inferInsert> {
  const cols: Partial<typeof balances.$inferInsert> = {};
  if (!fields) {
    return cols;
  }
  if (fields.tokenCredits !== undefined) {
    cols.tokenCredits = fields.tokenCredits;
  }
  if (fields.autoRefillEnabled !== undefined) {
    cols.autoRefillEnabled = fields.autoRefillEnabled;
  }
  if (fields.refillIntervalValue !== undefined) {
    cols.refillIntervalValue = fields.refillIntervalValue;
  }
  if (fields.refillIntervalUnit !== undefined) {
    cols.refillIntervalUnit = fields.refillIntervalUnit;
  }
  if (fields.refillAmount !== undefined) {
    cols.refillAmount = fields.refillAmount;
  }
  if (fields.lastRefill !== undefined) {
    cols.lastRefill = fields.lastRefill;
  }
  return cols;
}

export function createTransactionMethods(
  _mongoose: typeof import('mongoose'),
  txMethods: {
    getMultiplier: (params: MultiplierParams) => number;
    getCacheMultiplier: (params: CacheMultiplierParams) => number | null;
  },
): {
  updateBalance: ({
    user,
    incrementValue,
    setValues,
  }: {
    user: string;
    incrementValue: number;
    setValues?: IBalanceUpdate;
  }) => Promise<IBalance>;
  bulkInsertTransactions: (docs: TransactionData[]) => Promise<void>;
  findBalanceByUser: (user: string) => Promise<IBalance | null>;
  upsertBalanceFields: (user: string, fields: IBalanceUpdate) => Promise<IBalance | null>;
  getTransactions: (filter: TransactionQueryFilter) => Promise<ITransaction[]>;
  deleteTransactions: (filter: TransactionDeleteFilter) => Promise<DeleteResultSummary>;
  deleteBalances: (filter: BalanceDeleteFilter) => Promise<DeleteResultSummary>;
  createTransaction: (_txData: TxData) => Promise<TransactionResult | undefined>;
  createAutoRefillTransaction: (txData: TxData) => Promise<
    | {
        rate: number;
        user: string;
        balance: number;
        transaction: ITransaction;
      }
    | undefined
  >;
  createStructuredTransaction: (_txData: TxData) => Promise<TransactionResult | undefined>;
} {
  /** Calculate and set the tokenValue for a transaction */
  function calculateTokenValue(txn: InternalTxDoc) {
    const { valueKey, tokenType, model, endpointTokenConfig, inputTokenCount } = txn;
    const multiplier = Math.abs(
      txMethods.getMultiplier({
        valueKey,
        tokenType: tokenType as 'prompt' | 'completion' | undefined,
        model,
        endpointTokenConfig: endpointTokenConfig ?? undefined,
        inputTokenCount,
      }),
    );
    txn.rate = multiplier;
    txn.tokenValue = (txn.rawAmount ?? 0) * multiplier;
    if (txn.context && txn.tokenType === 'completion' && txn.context === 'incomplete') {
      txn.tokenValue = Math.ceil((txn.tokenValue ?? 0) * cancelRate);
      txn.rate = (txn.rate ?? 0) * cancelRate;
    }
  }

  /** Calculate token value for structured tokens */
  function calculateStructuredTokenValue(txn: InternalTxDoc) {
    if (!txn.tokenType) {
      txn.tokenValue = txn.rawAmount;
      return;
    }

    const { model, endpointTokenConfig, inputTokenCount } = txn;
    const etConfig = endpointTokenConfig ?? undefined;

    if (txn.tokenType === 'prompt') {
      const inputMultiplier = txMethods.getMultiplier({
        tokenType: 'prompt',
        model,
        endpointTokenConfig: etConfig,
        inputTokenCount,
      });
      const writeMultiplier =
        txMethods.getCacheMultiplier({
          cacheType: 'write',
          model,
          endpointTokenConfig: etConfig,
          inputTokenCount,
        }) ?? inputMultiplier;
      const readMultiplier =
        txMethods.getCacheMultiplier({
          cacheType: 'read',
          model,
          endpointTokenConfig: etConfig,
          inputTokenCount,
        }) ?? inputMultiplier;

      txn.rateDetail = {
        input: inputMultiplier,
        write: writeMultiplier,
        read: readMultiplier,
      };

      const totalPromptTokens =
        Math.abs(txn.inputTokens ?? 0) +
        Math.abs(txn.writeTokens ?? 0) +
        Math.abs(txn.readTokens ?? 0);

      if (totalPromptTokens > 0) {
        txn.rate =
          (Math.abs(inputMultiplier * (txn.inputTokens ?? 0)) +
            Math.abs(writeMultiplier * (txn.writeTokens ?? 0)) +
            Math.abs(readMultiplier * (txn.readTokens ?? 0))) /
          totalPromptTokens;
      } else {
        txn.rate = Math.abs(inputMultiplier);
      }

      txn.tokenValue = -(
        Math.abs(txn.inputTokens ?? 0) * inputMultiplier +
        Math.abs(txn.writeTokens ?? 0) * writeMultiplier +
        Math.abs(txn.readTokens ?? 0) * readMultiplier
      );

      txn.rawAmount = -totalPromptTokens;
    } else if (txn.tokenType === 'completion') {
      const multiplier = txMethods.getMultiplier({
        tokenType: txn.tokenType,
        model,
        endpointTokenConfig: etConfig,
        inputTokenCount,
      });
      txn.rate = Math.abs(multiplier);
      txn.tokenValue = -Math.abs(txn.rawAmount ?? 0) * multiplier;
      txn.rawAmount = -Math.abs(txn.rawAmount ?? 0);
    }

    if (txn.context && txn.tokenType === 'completion' && txn.context === 'incomplete') {
      txn.tokenValue = Math.ceil((txn.tokenValue ?? 0) * cancelRate);
      txn.rate = (txn.rate ?? 0) * cancelRate;
      if (txn.rateDetail) {
        txn.rateDetail = Object.fromEntries(
          Object.entries(txn.rateDetail).map(([k, v]) => [k, v * cancelRate]),
        );
      }
    }
  }

  /** Builds the calculator's mutable working doc from caller-supplied transaction data. */
  function buildTxn(txData: TxData): InternalTxDoc {
    return {
      valueKey: txData.valueKey,
      tokenType: txData.tokenType,
      model: txData.model,
      context: txData.context,
      rawAmount: txData.rawAmount,
      inputTokens: txData.inputTokens,
      writeTokens: txData.writeTokens,
      readTokens: txData.readTokens,
      endpointTokenConfig: txData.endpointTokenConfig,
      inputTokenCount: txData.inputTokenCount,
    };
  }

  /** Inserts one ledger row (the computed `txn` merged with the caller's refs) and returns it. */
  async function insertTransaction(
    db: DbClient,
    source: TxData,
    txn: InternalTxDoc,
  ): Promise<TransactionRow> {
    const [row] = await db
      .insert(transactions)
      .values({
        userId: String(source.user),
        conversationId: source.conversationId ?? null,
        tokenType: txn.tokenType as 'prompt' | 'completion' | 'credits',
        model: txn.model ?? null,
        context: txn.context ?? null,
        valueKey: txn.valueKey ?? null,
        rate: txn.rate ?? null,
        rawAmount: txn.rawAmount ?? null,
        tokenValue: txn.tokenValue ?? null,
        rateDetail: txn.rateDetail ?? null,
        inputTokens: txn.inputTokens ?? null,
        writeTokens: txn.writeTokens ?? null,
        readTokens: txn.readTokens ?? null,
        tenantId: getInsertTenantId(),
      })
      .returning();
    return row;
  }

  /**
   * Atomically upserts a user's balance by `delta`, clamped at zero (`GREATEST(0, credits + delta)`).
   * Replaces the Mongo optimistic-concurrency retry loop with a single `ON CONFLICT` statement, so it
   * is race-free and composes inside the caller's transaction (the ledger insert + this upsert commit
   * together, p2-schema §2e). `setValues` are applied on both insert and update.
   */
  async function applyBalanceDelta(
    db: DbClient,
    userId: string,
    delta: number,
    setValues?: IBalanceUpdate,
  ): Promise<IBalance> {
    const setCols = mapBalanceUpdateColumns(setValues);
    const [row] = await db
      .insert(balances)
      .values({
        userId,
        tokenCredits: sql`GREATEST(0, ${delta}::double precision)`,
        tenantId: getInsertTenantId(),
        ...setCols,
      })
      .onConflictDoUpdate({
        target: [balances.userId, balances.tenantId],
        set: {
          tokenCredits: sql`GREATEST(0, ${balances.tokenCredits} + ${delta}::double precision)`,
          ...setCols,
        },
      })
      .returning();
    if (!row) {
      throw new Error(`Failed to update balance for user ${userId}`);
    }
    return toBalanceDoc(row);
  }

  /**
   * Updates a user's token balance by `incrementValue`, clamped at zero. The atomic `ON CONFLICT`
   * upsert makes the former retry/backoff machinery unnecessary; always resolves to the new balance.
   */
  async function updateBalance({
    user,
    incrementValue,
    setValues,
  }: {
    user: string;
    incrementValue: number;
    setValues?: IBalanceUpdate;
  }): Promise<IBalance> {
    return applyBalanceDelta(getDb(), user, incrementValue, setValues);
  }

  /**
   * Creates an auto-refill transaction that also updates balance, atomically.
   */
  async function createAutoRefillTransaction(txData: TxData): Promise<
    | {
        rate: number;
        user: string;
        balance: number;
        transaction: ITransaction;
      }
    | undefined
  > {
    if (txData.rawAmount != null && isNaN(txData.rawAmount)) {
      return;
    }
    const txn = buildTxn(txData);
    calculateTokenValue(txn);

    const { inserted, balance } = await inTransaction(getDb(), async (tx) => {
      const insertedRow = await insertTransaction(tx, txData, txn);
      const balanceDoc = await applyBalanceDelta(tx, String(txData.user), txData.rawAmount ?? 0, {
        lastRefill: new Date(),
      });
      return { inserted: insertedRow, balance: balanceDoc };
    });

    const result = {
      rate: txn.rate as number,
      user: String(txData.user),
      balance: balance.tokenCredits,
      transaction: toTransactionDoc(inserted),
    };
    logger.debug('[Balance.check] Auto-refill performed', result);
    return result;
  }

  /**
   * Creates a transaction and updates the balance. When balance tracking is enabled the ledger
   * insert and the balance upsert commit in one transaction.
   */
  async function createTransaction(txData: TxData): Promise<TransactionResult | undefined> {
    if (txData.rawAmount != null && isNaN(txData.rawAmount)) {
      return;
    }
    if (txData.transactions?.enabled === false) {
      return;
    }

    const txn = buildTxn(txData);
    calculateTokenValue(txn);

    if (!txData.balance?.enabled) {
      await insertTransaction(getDb(), txData, txn);
      return;
    }

    const incrementValue = txn.tokenValue as number;
    const balance = await inTransaction(getDb(), async (tx) => {
      await insertTransaction(tx, txData, txn);
      return applyBalanceDelta(tx, String(txData.user), incrementValue);
    });

    return {
      rate: txn.rate as number,
      user: String(txData.user),
      balance: balance.tokenCredits,
      [txn.tokenType as string]: incrementValue,
    } as TransactionResult;
  }

  /**
   * Creates a structured transaction and updates the balance, atomically when balance is enabled.
   */
  async function createStructuredTransaction(
    txData: TxData,
  ): Promise<TransactionResult | undefined> {
    if (txData.transactions?.enabled === false) {
      return;
    }

    const txn = buildTxn(txData);
    calculateStructuredTokenValue(txn);

    if (!txData.balance?.enabled) {
      await insertTransaction(getDb(), txData, txn);
      return;
    }

    const incrementValue = txn.tokenValue as number;
    const balance = await inTransaction(getDb(), async (tx) => {
      await insertTransaction(tx, txData, txn);
      return applyBalanceDelta(tx, String(txData.user), incrementValue);
    });

    return {
      rate: txn.rate as number,
      user: String(txData.user),
      balance: balance.tokenCredits,
      [txn.tokenType as string]: incrementValue,
    } as TransactionResult;
  }

  /**
   * Queries and retrieves transactions based on a given filter.
   */
  async function getTransactions(filter: TransactionQueryFilter): Promise<ITransaction[]> {
    try {
      const conditions = [];
      if (filter.user !== undefined) {
        conditions.push(eq(transactions.userId, filter.user));
      }
      if (filter.context !== undefined) {
        conditions.push(eq(transactions.context, filter.context));
      }
      if (filter.conversationId !== undefined) {
        conditions.push(eq(transactions.conversationId, filter.conversationId));
      }
      const rows = await getDb()
        .select()
        .from(transactions)
        .where(conditions.length ? and(...conditions) : undefined);
      return rows.map(toTransactionDoc);
    } catch (error) {
      logger.error('Error querying transactions:', error);
      throw error;
    }
  }

  /** Retrieves a user's balance record. */
  async function findBalanceByUser(user: string): Promise<IBalance | null> {
    const [row] = await getDb().select().from(balances).where(eq(balances.userId, user)).limit(1);
    return row ? toBalanceDoc(row) : null;
  }

  /** Upserts balance fields for a user (no clamp — raw column set), returning the new record. */
  async function upsertBalanceFields(
    user: string,
    fields: IBalanceUpdate,
  ): Promise<IBalance | null> {
    const setCols = mapBalanceUpdateColumns(fields);
    const [row] = await getDb()
      .insert(balances)
      .values({
        userId: user,
        tenantId: getInsertTenantId(),
        ...setCols,
      })
      .onConflictDoUpdate({
        target: [balances.userId, balances.tenantId],
        set: Object.keys(setCols).length ? setCols : { userId: user },
      })
      .returning();
    return row ? toBalanceDoc(row) : null;
  }

  /** Deletes transactions matching a filter. */
  async function deleteTransactions(filter: TransactionDeleteFilter): Promise<DeleteResultSummary> {
    const result = await getDb()
      .delete(transactions)
      .where(filter.user !== undefined ? eq(transactions.userId, filter.user) : undefined);
    return { acknowledged: true, deletedCount: result.rowCount ?? 0 };
  }

  /** Deletes balance records matching a filter. */
  async function deleteBalances(filter: BalanceDeleteFilter): Promise<DeleteResultSummary> {
    const result = await getDb()
      .delete(balances)
      .where(filter.user !== undefined ? eq(balances.userId, String(filter.user)) : undefined);
    return { acknowledged: true, deletedCount: result.rowCount ?? 0 };
  }

  async function bulkInsertTransactions(docs: TransactionData[]): Promise<void> {
    if (!docs.length) {
      return;
    }
    try {
      const tenantId = getInsertTenantId();
      await getDb()
        .insert(transactions)
        .values(
          docs.map((doc) => ({
            userId: doc.user,
            conversationId: doc.conversationId || null,
            tokenType: doc.tokenType,
            model: doc.model ?? null,
            context: doc.context ?? null,
            valueKey: doc.valueKey ?? null,
            rate: doc.rate ?? null,
            rawAmount: doc.rawAmount ?? null,
            tokenValue: doc.tokenValue ?? null,
            rateDetail: doc.rateDetail ?? null,
            inputTokens: doc.inputTokens ?? null,
            writeTokens: doc.writeTokens ?? null,
            readTokens: doc.readTokens ?? null,
            messageId: doc.messageId ?? null,
            tenantId,
          })),
        );
    } catch (error) {
      logger.error('[bulkInsertTransactions] Error inserting transaction docs:', error);
      throw error;
    }
  }

  return {
    updateBalance,
    bulkInsertTransactions,
    findBalanceByUser,
    upsertBalanceFields,
    getTransactions,
    deleteTransactions,
    deleteBalances,
    createTransaction,
    createAutoRefillTransaction,
    createStructuredTransaction,
  };
}

export type TransactionMethods = ReturnType<typeof createTransactionMethods>;
