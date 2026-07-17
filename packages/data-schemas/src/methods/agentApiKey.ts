import { and, desc, eq } from 'drizzle-orm';

import type { AgentApiKeyCreateResult, AgentApiKeyCreateData, AgentApiKeyListItem } from '~/types';
import type { Types } from 'mongoose';

import { agentApiKeys, publicAgentApiKeysColumns } from '~/db/schema';
import { getDb, getInsertTenantId, newId } from '~/db';
import { hashToken, getRandomValues } from '~/crypto';
import logger from '~/config/winston';

const API_KEY_PREFIX = 'sk-';
const API_KEY_LENGTH = 32;

export function createAgentApiKeyMethods(_mongoose: typeof import('mongoose')): {
  createAgentApiKey: (data: AgentApiKeyCreateData) => Promise<AgentApiKeyCreateResult>;
  validateAgentApiKey: (apiKey: string) => Promise<{ userId: string; keyId: string } | null>;
  listAgentApiKeys: (userId: string | Types.ObjectId) => Promise<AgentApiKeyListItem[]>;
  deleteAgentApiKey: (
    keyId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
  ) => Promise<boolean>;
  deleteAllAgentApiKeys: (userId: string | Types.ObjectId) => Promise<number>;
  getAgentApiKeyById: (
    keyId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
  ) => Promise<AgentApiKeyListItem | null>;
} {
  async function generateApiKey(): Promise<{ key: string; keyHash: string; keyPrefix: string }> {
    const randomPart = await getRandomValues(API_KEY_LENGTH);
    const key = `${API_KEY_PREFIX}${randomPart}`;
    const keyHash = await hashToken(key);
    const keyPrefix = key.slice(0, 8);
    return { key, keyHash, keyPrefix };
  }

  function toListItem(row: {
    id: string;
    name: string;
    keyPrefix: string;
    lastUsedAt: Date | null;
    expiresAt: Date | null;
    createdAt: Date;
  }): AgentApiKeyListItem {
    return {
      id: row.id,
      name: row.name,
      keyPrefix: row.keyPrefix,
      lastUsedAt: row.lastUsedAt ?? undefined,
      expiresAt: row.expiresAt ?? undefined,
      createdAt: row.createdAt,
    };
  }

  async function createAgentApiKey(data: AgentApiKeyCreateData): Promise<AgentApiKeyCreateResult> {
    try {
      const { key, keyHash, keyPrefix } = await generateApiKey();

      const rows = await getDb()
        .insert(agentApiKeys)
        .values({
          id: newId(),
          userId: String(data.userId),
          name: data.name,
          keyHash,
          keyPrefix,
          expiresAt: data.expiresAt ?? null,
          tenantId: getInsertTenantId(),
        })
        .returning(publicAgentApiKeysColumns);

      const row = rows[0];
      return {
        id: row.id,
        name: row.name,
        keyPrefix,
        key,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt ?? undefined,
      };
    } catch (error) {
      logger.error('[createAgentApiKey] Error creating API key:', error);
      throw error;
    }
  }

  async function validateAgentApiKey(
    apiKey: string,
  ): Promise<{ userId: string; keyId: string } | null> {
    try {
      const keyHash = await hashToken(apiKey);

      const rows = await getDb()
        .select({
          id: agentApiKeys.id,
          userId: agentApiKeys.userId,
          expiresAt: agentApiKeys.expiresAt,
        })
        .from(agentApiKeys)
        .where(eq(agentApiKeys.keyHash, keyHash))
        .limit(1);

      if (rows.length === 0) {
        return null;
      }

      const row = rows[0];
      if (row.expiresAt && new Date(row.expiresAt) < new Date()) {
        return null;
      }

      await getDb()
        .update(agentApiKeys)
        .set({ lastUsedAt: new Date() })
        .where(eq(agentApiKeys.id, row.id));

      return { userId: row.userId, keyId: row.id };
    } catch (error) {
      logger.error('[validateAgentApiKey] Error validating API key:', error);
      return null;
    }
  }

  async function listAgentApiKeys(userId: string | Types.ObjectId): Promise<AgentApiKeyListItem[]> {
    try {
      const rows = await getDb()
        .select(publicAgentApiKeysColumns)
        .from(agentApiKeys)
        .where(eq(agentApiKeys.userId, String(userId)))
        .orderBy(desc(agentApiKeys.createdAt));
      return rows.map(toListItem);
    } catch (error) {
      logger.error('[listAgentApiKeys] Error listing API keys:', error);
      throw error;
    }
  }

  async function deleteAgentApiKey(
    keyId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
  ): Promise<boolean> {
    try {
      const rows = await getDb()
        .delete(agentApiKeys)
        .where(and(eq(agentApiKeys.id, String(keyId)), eq(agentApiKeys.userId, String(userId))))
        .returning({ id: agentApiKeys.id });
      return rows.length > 0;
    } catch (error) {
      logger.error('[deleteAgentApiKey] Error deleting API key:', error);
      throw error;
    }
  }

  async function deleteAllAgentApiKeys(userId: string | Types.ObjectId): Promise<number> {
    try {
      const rows = await getDb()
        .delete(agentApiKeys)
        .where(eq(agentApiKeys.userId, String(userId)))
        .returning({ id: agentApiKeys.id });
      return rows.length;
    } catch (error) {
      logger.error('[deleteAllAgentApiKeys] Error deleting all API keys:', error);
      throw error;
    }
  }

  async function getAgentApiKeyById(
    keyId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
  ): Promise<AgentApiKeyListItem | null> {
    try {
      const rows = await getDb()
        .select(publicAgentApiKeysColumns)
        .from(agentApiKeys)
        .where(and(eq(agentApiKeys.id, String(keyId)), eq(agentApiKeys.userId, String(userId))))
        .limit(1);

      if (rows.length === 0) {
        return null;
      }
      return toListItem(rows[0]);
    } catch (error) {
      logger.error('[getAgentApiKeyById] Error getting API key:', error);
      throw error;
    }
  }

  return {
    createAgentApiKey,
    validateAgentApiKey,
    listAgentApiKeys,
    deleteAgentApiKey,
    deleteAllAgentApiKeys,
    getAgentApiKeyById,
  };
}

export type AgentApiKeyMethods = ReturnType<typeof createAgentApiKeyMethods>;
