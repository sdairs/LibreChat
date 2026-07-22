import type { TUserMemory, MemoriesResponse } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

/**
 * The GET /api/memories body. The server sends `charLimit` (per-partition value
 * cap, default 10000) but the shipped `MemoriesResponse` type omits it (§6) —
 * this extension restores it for the create/edit value-length guard.
 */
export type MemoriesResult = MemoriesResponse & { charLimit: number };

export interface CreateMemoryBody {
  key: string;
  value: string;
  agentId?: string;
}

export interface MemoryWriteResult {
  created?: boolean;
  updated?: boolean;
  memory: TUserMemory;
}

/** GET /api/memories — the user's memories + usage totals (USE+READ). */
export const listMemories = (client: HttpClient): Promise<MemoriesResult> =>
  client.get<MemoriesResult>(routes.memories);

/** POST /api/memories — create a memory (USE+CREATE); 409 on duplicate key. */
export const createMemory = (
  client: HttpClient,
  body: CreateMemoryBody,
): Promise<MemoryWriteResult> =>
  client.post<MemoryWriteResult, CreateMemoryBody>(routes.memories, body);

/**
 * PATCH /api/memories/:key — update a memory's value, or rename via `key`
 * (create-new + delete-old semantics) (USE+UPDATE). `agentId` scopes the write
 * to an agent partition.
 */
export const updateMemory = (
  client: HttpClient,
  key: string,
  body: { key?: string; value: string },
  agentId?: string,
): Promise<MemoryWriteResult> =>
  client.patch<MemoryWriteResult, { key?: string; value: string }>(
    routes.memoryByKey(key, agentId),
    body,
  );

/** DELETE /api/memories/:key — remove a memory (USE+UPDATE); 404 when missing. */
export const deleteMemory = (
  client: HttpClient,
  key: string,
  agentId?: string,
): Promise<{ deleted: boolean }> =>
  client.del<{ deleted: boolean }>(routes.memoryByKey(key, agentId));

/**
 * PATCH /api/memories/preferences — the per-user personalization opt-in/out,
 * persisted at `user.personalization.memories` (USE+OPT_OUT).
 */
export const setMemoryPreference = (
  client: HttpClient,
  memories: boolean,
): Promise<{ updated: boolean; preferences: { memories: boolean } }> =>
  client.patch<{ updated: boolean; preferences: { memories: boolean } }, { memories: boolean }>(
    routes.memoryPreferences,
    { memories },
  );
