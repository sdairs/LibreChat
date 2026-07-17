import {
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uuid,
} from 'drizzle-orm/pg-core';

import { pk, tenantIdColumn, tenantPolicy, timestamps } from './base';
import { users } from './auth';

/**
 * Token-spend ledger (P2(e)). Append-only rows written alongside the atomic `balances` upsert.
 * `conversation_id`/`message_id` are polymorphic refs with no FK (the convo may be absent/deleted).
 * `rate_detail` restores data that Mongo strict mode silently dropped (`spendTokens`).
 */
export const transactions = pgTable(
  'transactions',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id'),
    tokenType: text('token_type').notNull(),
    model: text('model'),
    context: text('context'),
    valueKey: text('value_key'),
    rate: doublePrecision('rate'),
    rawAmount: doublePrecision('raw_amount'),
    tokenValue: doublePrecision('token_value'),
    rateDetail: jsonb('rate_detail'),
    inputTokens: integer('input_tokens'),
    writeTokens: integer('write_tokens'),
    readTokens: integer('read_tokens'),
    messageId: uuid('message_id'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('transactions_user_id_created_at_idx').on(table.userId, table.createdAt.desc()),
    index('transactions_conversation_id_idx').on(table.conversationId),
    index('transactions_model_idx').on(table.model),
    tenantPolicy(),
  ],
).enableRLS();
