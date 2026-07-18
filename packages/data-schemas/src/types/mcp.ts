import type { MCPServerDB } from 'librechat-data-provider';

/**
 * Persisted MCP Server document shape. Extends the API interface with the
 * database-only fields (uuid `_id`, `author`, `tenantId`).
 */
export interface MCPServerDocument extends Omit<MCPServerDB, 'author' | '_id'> {
  _id: string;
  author: string;
  tenantId?: string;
}
