import type { TEndpointsConfig, TModelsConfig, TStartupConfig } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

export const getStartupConfig = (client: HttpClient): Promise<TStartupConfig> =>
  client.get<TStartupConfig>(routes.config);

export const getEndpoints = (client: HttpClient): Promise<TEndpointsConfig> =>
  client.get<TEndpointsConfig>(routes.endpoints);

export const getModels = (client: HttpClient): Promise<TModelsConfig> =>
  client.get<TModelsConfig>(routes.models);
