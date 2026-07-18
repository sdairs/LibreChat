import { logger } from '@librechat/data-schemas';
import type { IJobStore, IEventTransport } from './interfaces/IJobStore';
import { InMemoryJobStore } from './implementations/InMemoryJobStore';
import { InMemoryEventTransport } from './implementations/InMemoryEventTransport';

/**
 * Configuration for stream services (optional overrides)
 */
export interface StreamServicesConfig {
  /**
   * Options for the in-memory job store
   */
  inMemoryOptions?: {
    ttlAfterComplete?: number;
    maxJobs?: number;
    staleJobTimeout?: number;
  };
}

/**
 * Stream services result
 */
export interface StreamServices {
  jobStore: IJobStore;
  eventTransport: IEventTransport;
  isRedis: boolean;
}

/**
 * Create stream services (job store + event transport).
 *
 * Single-instance deployments use in-memory job storage and event transport;
 * resumable streams resume within the same process.
 */
export function createStreamServices(config: StreamServicesConfig = {}): StreamServices {
  const { inMemoryOptions } = config;

  const jobStore = new InMemoryJobStore({
    ttlAfterComplete: inMemoryOptions?.ttlAfterComplete ?? 300000, // 5 minutes
    maxJobs: inMemoryOptions?.maxJobs ?? 1000,
    // Failsafe for crashed/hung generations.
    staleJobTimeout: inMemoryOptions?.staleJobTimeout ?? 1_200_000, // 20 minutes
  });

  const eventTransport = new InMemoryEventTransport();

  logger.info('[StreamServices] Created in-memory stream services');

  return {
    jobStore,
    eventTransport,
    isRedis: false,
  };
}
