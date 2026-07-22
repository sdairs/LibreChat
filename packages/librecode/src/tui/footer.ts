import { truncateToWidth } from '@earendil-works/pi-tui';

import type { Component } from '@earendil-works/pi-tui';

import { roles } from './theme.js';
import { formatCost, formatTokens } from './telemetry.js';

import type { TokenTotals, ContextGauge } from './telemetry.js';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export interface FooterStatus {
  profileName: string;
  endpoint: string;
  model?: string;
  agentId?: string;
  spec?: string;
  temporary: boolean;
  memoriesOff: boolean;
  streaming: boolean;
  spinnerFrame: number;
  totals: TokenTotals;
  gauge: ContextGauge | null;
  tools: string[];
}

const targetSegment = (status: FooterStatus): string => {
  if (status.spec) {
    return `spec:${status.spec}`;
  }
  if (status.agentId) {
    return `agent:${status.agentId}`;
  }
  return status.model ? `${status.endpoint}/${status.model}` : status.endpoint;
};

const usageSegment = (totals: TokenTotals): string => {
  const tokens = `${formatTokens(totals.input)}↑ ${formatTokens(totals.output)}↓`;
  return totals.hasCost ? `${tokens} ${formatCost(totals.cost)}` : tokens;
};

const gaugeSegment = (gauge: ContextGauge): string => {
  const used = gauge.budget - gauge.remaining;
  const pct = Math.min(100, Math.max(0, Math.round((used / gauge.budget) * 100)));
  return `ctx ${pct}% (${formatTokens(gauge.remaining)} left)`;
};

/** Single-line status bar, rebuilt from a shared status object each render. */
export class Footer implements Component {
  constructor(private readonly status: FooterStatus) {}

  invalidate(): void {}

  render(width: number): string[] {
    const segments: string[] = [this.status.profileName, targetSegment(this.status)];

    if (this.status.temporary) {
      segments.push('temp');
    }
    if (this.status.memoriesOff) {
      segments.push('mem:off');
    }
    if (this.status.tools.length > 0) {
      segments.push(`tools:${this.status.tools.join(',')}`);
    }
    if (this.status.streaming) {
      segments.push(`${SPINNER[this.status.spinnerFrame % SPINNER.length]} streaming`);
    }
    segments.push(usageSegment(this.status.totals));
    if (this.status.gauge) {
      segments.push(gaugeSegment(this.status.gauge));
    }

    const line = roles.meta(segments.join(' · '));
    return [truncateToWidth(line, width)];
  }
}
