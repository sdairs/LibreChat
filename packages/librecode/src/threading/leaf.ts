import { buildTree } from 'librechat-data-provider';

import type { TMessage, ParentMessage } from 'librechat-data-provider';

/**
 * Resolves the active-branch leaf from the flat message list, mirroring the web
 * client's `selectActiveBranchTail` with `siblingIdx = 0` at every level: walk
 * the tree always choosing the last (most recently appended) sibling. The
 * returned message's `messageId` is the next turn's `parentMessageId`.
 */
export const resolveActiveLeaf = (messages: TMessage[]): TMessage | null => {
  const tree = buildTree({ messages }) as ParentMessage[] | null;
  if (!tree || tree.length === 0) {
    return null;
  }

  let siblings: ParentMessage[] = tree;
  let tail: TMessage | null = null;

  while (siblings.length > 0) {
    const active = siblings[siblings.length - 1];
    tail = active;
    siblings = (active.children ?? []) as ParentMessage[];
  }

  return tail;
};

/** The `parentMessageId` to thread onto, or `null` when the conversation is empty. */
export const resolveParentMessageId = (messages: TMessage[]): string | null =>
  resolveActiveLeaf(messages)?.messageId ?? null;

/** The active branch from root to leaf (last sibling at every level), for transcript replay. */
export const activeBranch = (messages: TMessage[]): TMessage[] => {
  const tree = buildTree({ messages }) as ParentMessage[] | null;
  if (!tree || tree.length === 0) {
    return [];
  }

  const path: TMessage[] = [];
  let siblings: ParentMessage[] = tree;

  while (siblings.length > 0) {
    const active = siblings[siblings.length - 1];
    path.push(active);
    siblings = (active.children ?? []) as ParentMessage[];
  }

  return path;
};
