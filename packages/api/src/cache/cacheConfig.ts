import { math, isEnabled } from '~/utils';

const cacheConfig: {
  CI: boolean;
  DEBUG_MEMORY_CACHE: boolean;
  BAN_DURATION: number;
  /**
   * TTL in milliseconds for MCP registry read-through caches
   * (`MCPServersRegistry.readThroughCache`/`readThroughCacheAll`).
   * @default 5000 (5 seconds)
   */
  MCP_REGISTRY_CACHE_TTL: number;
} = {
  CI: isEnabled(process.env.CI),
  DEBUG_MEMORY_CACHE: isEnabled(process.env.DEBUG_MEMORY_CACHE),
  BAN_DURATION: math(process.env.BAN_DURATION, 7200000),
  MCP_REGISTRY_CACHE_TTL: math(process.env.MCP_REGISTRY_CACHE_TTL, 5000),
};

export { cacheConfig };
