import type { TUserMemory, MemoryArtifact } from 'librechat-data-provider';
import type { MemoriesResult } from './service.js';

/** Usage totals track the shared personal pool only; agent-partition writes
 *  never move the personal usage badge. */
const isPersonal = (agentId?: string): boolean => agentId == null;

const samePartition = (memory: TUserMemory, agentId?: string): boolean =>
  (memory.agentId ?? undefined) === (agentId ?? undefined);

const recomputeUsage = (tokenLimit: number | null, totalTokens: number): number | null =>
  tokenLimit ? Math.min(100, Math.round((totalTokens / tokenLimit) * 100)) : null;

/**
 * Pure port of the SPA's `handleMemoryArtifact` (`client/src/utils/memory.ts`):
 * applies an in-turn `type:'memory'` attachment to a cached memories list,
 * upserting/deleting by (key, partition) and keeping the personal-pool token
 * totals + usage percentage in sync. Returns the next state, or `undefined`
 * when the artifact is a no-op (e.g. `type:'error'`, empty update, missing
 * delete target) so the caller can keep the current cache.
 */
export const applyMemoryArtifact = (params: {
  memoryArtifact: MemoryArtifact;
  currentData: MemoriesResult;
}): MemoriesResult | undefined => {
  const { memoryArtifact, currentData } = params;
  const { type, key, value, tokenCount = 0, agentId } = memoryArtifact;

  if (type === 'update' && !value) {
    return undefined;
  }

  const memories = currentData.memories;
  const existingIndex = memories.findIndex((m) => m.key === key && samePartition(m, agentId));

  if (type === 'delete') {
    if (existingIndex === -1) {
      return undefined;
    }
    const removed = memories[existingIndex];
    const nextMemories = [...memories];
    nextMemories.splice(existingIndex, 1);
    const totalTokens = isPersonal(agentId)
      ? currentData.totalTokens - (removed.tokenCount ?? 0)
      : currentData.totalTokens;
    return {
      ...currentData,
      memories: nextMemories,
      totalTokens,
      usagePercentage: recomputeUsage(currentData.tokenLimit, totalTokens),
    };
  }

  if (type === 'update') {
    const updated: TUserMemory = {
      key,
      value: value ?? '',
      tokenCount,
      updated_at: new Date().toISOString(),
      ...(agentId != null ? { agentId } : {}),
    };
    let totalTokens = currentData.totalTokens;
    let nextMemories: TUserMemory[];
    if (existingIndex >= 0) {
      if (isPersonal(agentId)) {
        totalTokens = totalTokens - (memories[existingIndex].tokenCount ?? 0) + tokenCount;
      }
      nextMemories = [...memories];
      nextMemories[existingIndex] = { ...updated, agentName: memories[existingIndex].agentName };
    } else {
      if (isPersonal(agentId)) {
        totalTokens = totalTokens + tokenCount;
      }
      nextMemories = [...memories, updated];
    }
    return {
      ...currentData,
      memories: nextMemories,
      totalTokens,
      usagePercentage: recomputeUsage(currentData.tokenLimit, totalTokens),
    };
  }

  return undefined;
};
