import { StepTypes, ContentTypes } from 'librechat-data-provider';

import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import type { RunStepData, MessageDeltaData } from '../stream/events.js';

export interface TextPart {
  kind: 'text';
  text: string;
}

export interface ReasoningPart {
  kind: 'reasoning';
  text: string;
}

export type ToolStatus = 'running' | 'completed' | 'error';

/** Client-side HITL projection stamped onto a tool card from a pending action. */
export type ToolApprovalState = 'pending' | 'approved' | 'rejected' | 'edited' | 'responded';

export interface ToolPart {
  kind: 'tool';
  id: string;
  stepId?: string;
  name: string;
  args: string;
  output?: string;
  error?: string;
  status: ToolStatus;
  approval?: ToolApprovalState;
}

export type MessagePart = TextPart | ReasoningPart | ToolPart;

interface NormalizedCall {
  id?: string;
  name: string;
  args: string;
  output?: string;
  inputValidationError?: boolean;
}

const argsToString = (args?: string | Record<string, unknown>): string => {
  if (args === undefined) {
    return '';
  }
  if (typeof args === 'string') {
    return args;
  }
  const serialized = JSON.stringify(args);
  return serialized === '{}' ? '' : serialized;
};

/**
 * The wire `on_run_step_completed` frame nests the {@link Agents.ToolEndEvent}
 * under a `result` key; older shapes carry it flat. Accept both.
 */
export type ToolCompletedData = Agents.ToolEndEvent | { result?: Agents.ToolEndEvent };

const unwrapToolEnd = (data: ToolCompletedData): Agents.ToolEndEvent | undefined => {
  if ('result' in data && data.result) {
    return data.result;
  }
  if ('tool_call' in data || 'id' in data) {
    return data as Agents.ToolEndEvent;
  }
  return undefined;
};

/** Flattens the two AgentToolCall shapes (agents `tool_call` and legacy `function`). */
const normalizeCall = (call: Agents.AgentToolCall): NormalizedCall => {
  if ('function' in call) {
    return {
      id: call.id,
      name: call.function.name,
      args: call.function.arguments ?? '',
      output: call.function.output ?? undefined,
    };
  }
  return {
    id: call.id,
    name: call.name ?? 'tool',
    args: argsToString(call.args),
    output: call.output,
    inputValidationError: call.inputValidationError === true,
  };
};

/**
 * The in-flight assistant message: an ordered list of content parts accumulated
 * from SSE deltas and run-step events. `updateContent(snapshot)` on the render
 * component reads `parts` each delta, mirroring the web client's snapshot rebuild.
 */
export class AssistantModel {
  readonly parts: MessagePart[] = [];
  private readonly toolsById = new Map<string, ToolPart>();
  private readonly stepToolIds = new Map<string, string[]>();

  private lastOfKind(kind: 'text' | 'reasoning'): TextPart | ReasoningPart | null {
    const last = this.parts[this.parts.length - 1];
    if (last && last.kind === kind) {
      return last;
    }
    return null;
  }

  appendText(delta: MessageDeltaData): void {
    this.appendFlow('text', collectDelta(delta, 'text'));
  }

  appendReasoning(delta: MessageDeltaData): void {
    this.appendFlow('reasoning', collectDelta(delta, 'think'));
  }

  private appendFlow(kind: 'text' | 'reasoning', chunk: string): void {
    if (chunk === '') {
      return;
    }
    const existing = this.lastOfKind(kind);
    if (existing) {
      existing.text += chunk;
      return;
    }
    this.parts.push(kind === 'text' ? { kind, text: chunk } : { kind, text: chunk });
  }

  private registerTool(stepId: string, call: Agents.AgentToolCall): void {
    const normalized = normalizeCall(call);
    const id = normalized.id ?? `${stepId}:${this.toolsById.size}`;
    if (this.toolsById.has(id)) {
      const part = this.toolsById.get(id);
      if (part && normalized.name) {
        part.name = normalized.name;
      }
      return;
    }
    const part: ToolPart = {
      kind: 'tool',
      id,
      stepId,
      name: normalized.name,
      args: normalized.args,
      status: 'running',
    };
    this.toolsById.set(id, part);
    const ids = this.stepToolIds.get(stepId) ?? [];
    ids.push(id);
    this.stepToolIds.set(stepId, ids);
    this.parts.push(part);
  }

  onRunStep(data: RunStepData & { stepDetails?: Agents.StepDetails }): void {
    const details = data.stepDetails;
    if (!details || details.type !== StepTypes.TOOL_CALLS || !data.id) {
      return;
    }
    for (const call of details.tool_calls) {
      this.registerTool(data.id, call);
    }
  }

  onRunStepDelta(data: { id?: string; delta?: Agents.ToolCallDelta }): void {
    if (!data.id || !data.delta?.tool_calls) {
      return;
    }
    const ids = this.stepToolIds.get(data.id) ?? [];
    for (const chunk of data.delta.tool_calls) {
      const index = chunk.index ?? 0;
      const toolId = ids[index];
      const part = toolId ? this.toolsById.get(toolId) : undefined;
      if (part && chunk.args) {
        part.args += chunk.args;
      }
    }
  }

  onRunStepCompleted(data: ToolCompletedData): void {
    const event = unwrapToolEnd(data);
    if (!event?.tool_call) {
      return;
    }
    const call = normalizeCall(event.tool_call);
    const ids = this.stepToolIds.get(event.id) ?? [];
    const toolId = call.id ?? ids[0];
    const part = toolId ? this.toolsById.get(toolId) : undefined;
    if (!part) {
      return;
    }
    if (call.args !== '') {
      part.args = call.args;
    }
    if (call.inputValidationError) {
      part.status = 'error';
      part.error = 'Input validation failed';
      return;
    }
    part.output = call.output ?? part.output;
    part.status = 'completed';
  }

  /**
   * Ensures a tool card exists for `toolCallId` — used when a HITL pause (live or
   * on reconnect) references a tool call whose run-step card has not been created,
   * so the paused tool is still visible in the transcript.
   */
  ensureToolCard(toolCallId: string, name: string, args: string): void {
    if (this.toolsById.has(toolCallId)) {
      return;
    }
    const part: ToolPart = { kind: 'tool', id: toolCallId, name, args, status: 'running' };
    this.toolsById.set(toolCallId, part);
    this.parts.push(part);
  }

  /**
   * Stamps a HITL approval state onto the tool card matching `toolCallId`
   * (the tool_call_id equals the tool part's `id`). Returns the tool name for
   * caller messaging, or `undefined` when no matching card exists yet.
   */
  setApproval(toolCallId: string, approval: ToolApprovalState): string | undefined {
    const part = this.toolsById.get(toolCallId);
    if (!part) {
      return undefined;
    }
    part.approval = approval;
    if (approval === 'rejected') {
      part.status = part.status === 'running' ? 'completed' : part.status;
    }
    return part.name;
  }

  /** Seeds text/reasoning parts from a resume snapshot's aggregated content. */
  hydrate(parts?: TMessageContentParts[]): void {
    if (!parts) {
      return;
    }
    for (const part of parts) {
      if (!part) {
        continue;
      }
      if (part.type === ContentTypes.TEXT) {
        const value = part[ContentTypes.TEXT];
        this.appendFlow('text', typeof value === 'string' ? value : (value?.value ?? ''));
        continue;
      }
      if (part.type === ContentTypes.THINK) {
        const value = part[ContentTypes.THINK];
        this.appendFlow('reasoning', typeof value === 'string' ? value : String(value ?? ''));
      }
    }
  }

  isEmpty(): boolean {
    return this.parts.length === 0;
  }
}

const collectDelta = (delta: MessageDeltaData, field: 'text' | 'think'): string => {
  const content = delta.delta?.content;
  if (!content) {
    return '';
  }
  let out = '';
  for (const part of content) {
    const value = part[field];
    if (typeof value === 'string') {
      out += value;
    }
  }
  return out;
};
