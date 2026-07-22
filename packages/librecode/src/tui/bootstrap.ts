import { getStartupConfig, getEndpoints, getModels } from '../bootstrap/service.js';

import type { TModelsConfig, TEndpointsConfig, TStartupConfig } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

export interface BootstrapConfig {
  startupConfig: TStartupConfig;
  endpointsConfig: TEndpointsConfig;
  modelsConfig: TModelsConfig;
}

/** Loads the three bootstrap payloads in parallel (independent authorized reads). */
export const bootstrap = async (client: HttpClient): Promise<BootstrapConfig> => {
  const [startupConfig, endpointsConfig, modelsConfig] = await Promise.all([
    getStartupConfig(client),
    getEndpoints(client),
    getModels(client),
  ]);
  return { startupConfig, endpointsConfig, modelsConfig };
};
