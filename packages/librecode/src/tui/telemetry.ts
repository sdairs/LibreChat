import { promptTokensFromUsage, reconcileContextUsage } from 'librechat-data-provider';

import type { TTokenUsageEvent, TContextUsageEvent } from 'librechat-data-provider';

export interface TokenTotals {
  input: number;
  output: number;
  cost: number;
  hasCost: boolean;
}

export interface ContextGauge {
  remaining: number;
  budget: number;
}

export const emptyTotals = (): TokenTotals => ({ input: 0, output: 0, cost: 0, hasCost: false });

/** Folds one `on_token_usage` event into the running session totals (all buckets). */
export const addTokenUsage = (totals: TokenTotals, event: TTokenUsageEvent): TokenTotals => {
  const next: TokenTotals = {
    input: totals.input + (event.input_tokens ?? 0),
    output: totals.output + (event.output_tokens ?? 0),
    cost: totals.cost + (typeof event.cost === 'number' ? event.cost : 0),
    hasCost: totals.hasCost || typeof event.cost === 'number',
  };
  return next;
};

/** Derives the display gauge from a context snapshot (post-reconciliation). */
export const gaugeFrom = (event: TContextUsageEvent): ContextGauge | null => {
  const budget = event.contextBudget ?? event.breakdown?.maxContextTokens;
  if (typeof budget !== 'number' || budget <= 0) {
    return null;
  }
  const remaining =
    typeof event.remainingContextTokens === 'number'
      ? event.remainingContextTokens
      : budget - (event.breakdown?.messageTokens ?? 0);
  return { remaining: Math.max(0, remaining), budget };
};

/** Reconciles the last context snapshot against a real prompt count from token usage. */
export const reconcile = (
  snapshot: TContextUsageEvent,
  usage: TTokenUsageEvent,
): TContextUsageEvent => reconcileContextUsage(snapshot, promptTokensFromUsage(usage));

/** Compacts a token count as `1.2k` / `3.4M` for the status line. */
export const formatTokens = (value: number): string => {
  if (value < 1000) {
    return String(value);
  }
  if (value < 1_000_000) {
    return `${(value / 1000).toFixed(1)}k`;
  }
  return `${(value / 1_000_000).toFixed(1)}M`;
};

export const formatCost = (value: number): string => `$${value.toFixed(value < 0.01 ? 5 : 4)}`;
