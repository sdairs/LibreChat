import {
  StepEvents,
  UsageEvents,
  ContentTypes,
  SteerEvents,
  ApprovalEvents,
} from 'librechat-data-provider';

import type {
  TMessage,
  TAttachment,
  TPendingSteer,
  TConversation,
  TTokenUsageEvent,
  TContextUsageEvent,
  TSteerAppliedEvent,
  TMessageContentParts,
} from 'librechat-data-provider';

/** Event-key names carried on `message` frames whose JSON has an `event` key. */
export type StreamEventName = StepEvents | UsageEvents | ApprovalEvents | SteerEvents;

/** One content part inside an `on_message_delta` / `on_reasoning_delta` frame. */
export interface DeltaContentPart {
  type: ContentTypes | string;
  text?: string;
  think?: string;
}

/** Payload of `on_message_delta` and `on_reasoning_delta` step events. */
export interface MessageDeltaData {
  id?: string;
  delta?: { content?: DeltaContentPart[] };
}

/** Payload of run-step lifecycle events (`on_run_step`, `on_run_step_completed`, …). */
export interface RunStepData {
  stepIndex?: number;
  id?: string;
  type?: string;
  index?: number;
  runId?: string;
}

/** Payload of `on_pending_action` (HITL tool approval / ask-user question). */
export interface PendingActionData {
  toolCallId?: string;
  runId?: string;
  type?: string;
}

export type StepEventData =
  | MessageDeltaData
  | RunStepData
  | PendingActionData
  | TTokenUsageEvent
  | TContextUsageEvent
  | TSteerAppliedEvent;

export interface CreatedFrame {
  created: true;
  message: TMessage;
  streamId: string;
}

export interface TitleData {
  conversationId: string;
  title: string;
}

export interface FinalFrame {
  final: true;
  conversation: TConversation;
  title?: string;
  requestMessage: TMessage;
  responseMessage: TMessage;
  aborted?: boolean;
  earlyAbort?: boolean;
  pendingSteers?: TPendingSteer[];
}

export interface ContentPartFrame {
  type: ContentTypes | string;
  index?: number;
  text?: string;
  think?: string;
}

/** Catch-up state delivered once on the first frame of a `?resume=true` reattach. */
export interface ResumeState {
  conversationId?: string;
  userMessage?: TMessage;
  responseMessageId?: string;
  aggregatedContent?: TMessageContentParts[];
  runSteps?: RunStepData[];
  collectedUsage?: TTokenUsageEvent[];
  contextUsage?: TContextUsageEvent;
  iconURL?: string;
  model?: string;
  sender?: string;
  pendingAction?: PendingActionData;
  pendingSteers?: TPendingSteer[];
  titleEvent?: TitleData;
  replayEvents?: RawFrame[];
}

export interface SyncFrame {
  sync: true;
  resumeState?: ResumeState;
  pendingEvents?: RawFrame[];
}

export interface StreamErrorPayload {
  message?: string;
  error?: string;
  code?: string | number;
}

/**
 * A parsed `message`-event JSON object before discrimination. All discriminant
 * keys are optional; exactly one branch is populated per frame.
 */
export interface RawFrame {
  created?: boolean;
  message?: TMessage;
  streamId?: string;
  event?: string;
  data?: StepEventData | TitleData | TAttachment;
  sync?: boolean;
  resumeState?: ResumeState;
  pendingEvents?: RawFrame[];
  final?: boolean;
  conversation?: TConversation;
  title?: string;
  requestMessage?: TMessage;
  responseMessage?: TMessage;
  aborted?: boolean;
  earlyAbort?: boolean;
  pendingSteers?: TPendingSteer[];
  type?: string;
  index?: number;
  text?: string;
  think?: string;
}

/** Callback surface for the SSE frame taxonomy (§4.3 of the M0 contract). */
export interface StreamListener {
  onOpen?(): void;
  onCreated?(frame: CreatedFrame): void;
  onStepEvent?(name: StreamEventName, data: StepEventData): void;
  onContentPart?(frame: ContentPartFrame): void;
  onTitle?(data: TitleData): void;
  onAttachment?(attachment: TAttachment): void;
  onSync?(frame: SyncFrame): void;
  onFinal?(frame: FinalFrame): void;
  onError?(error: StreamErrorPayload): void;
}

/** Concatenates the text of an `on_message_delta` / `on_reasoning_delta` payload. */
export const deltaText = (data: MessageDeltaData): string => {
  const parts = data.delta?.content;
  if (!parts) {
    return '';
  }

  let out = '';
  for (const part of parts) {
    if (part.type === ContentTypes.TEXT && typeof part.text === 'string') {
      out += part.text;
    } else if (part.type === ContentTypes.THINK && typeof part.think === 'string') {
      out += part.think;
    }
  }

  return out;
};

/** Concatenates the text across a set of persisted/aggregated content parts. */
export const contentPartsText = (parts?: Array<TMessageContentParts | undefined>): string => {
  if (!parts) {
    return '';
  }

  let out = '';
  for (const part of parts) {
    if (!part) {
      continue;
    }
    if (part.type === ContentTypes.TEXT) {
      const value = part[ContentTypes.TEXT];
      out += typeof value === 'string' ? value : (value?.value ?? '');
    }
  }

  return out;
};

const TITLE_EVENT = 'title';
const ATTACHMENT_EVENT = 'attachment';

/** Routes one parsed `message`-event frame to the matching listener callback. */
export const dispatchFrame = (raw: RawFrame, listener: StreamListener): void => {
  if (raw.created === true && raw.message && typeof raw.streamId === 'string') {
    listener.onCreated?.({ created: true, message: raw.message, streamId: raw.streamId });
    return;
  }

  if (typeof raw.event === 'string') {
    if (raw.event === TITLE_EVENT) {
      listener.onTitle?.(raw.data as TitleData);
      return;
    }
    if (raw.event === ATTACHMENT_EVENT) {
      listener.onAttachment?.(raw.data as TAttachment);
      return;
    }
    listener.onStepEvent?.(raw.event as StreamEventName, raw.data as StepEventData);
    return;
  }

  if (raw.sync === true) {
    listener.onSync?.({
      sync: true,
      resumeState: raw.resumeState,
      pendingEvents: raw.pendingEvents,
    });
    return;
  }

  if (raw.final === true && raw.conversation && raw.requestMessage && raw.responseMessage) {
    listener.onFinal?.({
      final: true,
      conversation: raw.conversation,
      title: raw.title,
      requestMessage: raw.requestMessage,
      responseMessage: raw.responseMessage,
      aborted: raw.aborted,
      earlyAbort: raw.earlyAbort,
      pendingSteers: raw.pendingSteers,
    });
    return;
  }

  if (typeof raw.type === 'string') {
    listener.onContentPart?.({
      type: raw.type,
      index: raw.index,
      text: raw.text,
      think: raw.think,
    });
  }
};
