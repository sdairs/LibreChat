import { ServerConfigsCacheInMemory } from './ServerConfigsCacheInMemory';

export type ServerConfigsCache = ServerConfigsCacheInMemory;

/** Namespace for YAML-loaded app-level MCP configs. */
export const APP_CACHE_NAMESPACE = 'App' as const;

/** Namespace for admin-defined config-override MCP server inspection results. */
export const CONFIG_CACHE_NAMESPACE = 'Config' as const;

/**
 * Factory for creating a ServerConfigsCache. Single-instance deployments use the
 * in-memory implementation unconditionally; the Redis-backed variants (per-key
 * and aggregate-key) have been excised.
 */
export class ServerConfigsCacheFactory {
  /**
   * Create a ServerConfigsCache instance.
   *
   * @param _namespace - Retained for call-site compatibility; unused for in-memory storage.
   * @param _leaderOnly - Retained for call-site compatibility; unused for in-memory storage.
   * @returns ServerConfigsCache instance
   */
  static create(_namespace: string, _leaderOnly: boolean): ServerConfigsCache {
    return new ServerConfigsCacheInMemory();
  }
}
