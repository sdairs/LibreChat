import { mergeFileConfig } from 'librechat-data-provider';

import type { FileConfig, EndpointFileConfig, TFileConfig } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

/**
 * `GET /api/files/config` returns only the yaml-configured subset; the SPA (and
 * therefore the CLI) must merge it with the built-in defaults via
 * `mergeFileConfig` — that revives the mimetype regexes and fills the 512 MB /
 * 10-file ceilings (§1.3 of the files surface).
 */
export const getFileConfig = async (client: HttpClient): Promise<FileConfig> => {
  const dynamic = await client.get<TFileConfig>(routes.filesConfig);
  return mergeFileConfig(dynamic);
};

/** Resolves the per-endpoint file config, falling back to the `default` bucket. */
export const endpointFileConfig = (config: FileConfig, endpoint: string): EndpointFileConfig =>
  config.endpoints[endpoint] ?? config.endpoints.default ?? {};

const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(0)} MB`;

export interface LimitCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Client-side pre-flight of the server's own filter (`filterFile`): unsupported
 * mimetype or oversize file. Returns a friendly reason instead of letting the
 * upload 500. `checkType` and the regex arrays come straight from the merged
 * config, so this mirrors the server exactly.
 */
export const checkUploadLimits = (
  config: FileConfig,
  endpoint: string,
  file: { type: string; bytes: number },
): LimitCheck => {
  const endpointConfig = endpointFileConfig(config, endpoint);
  const sizeLimit = endpointConfig.fileSizeLimit ?? config.serverFileSizeLimit;
  if (sizeLimit !== undefined && file.bytes > sizeLimit) {
    return {
      ok: false,
      reason: `File is ${megabytes(file.bytes)}, over the ${megabytes(sizeLimit)} limit for ${endpoint}.`,
    };
  }
  const supported = endpointConfig.supportedMimeTypes;
  if (supported && supported.length > 0 && !config.checkType?.(file.type, supported)) {
    return {
      ok: false,
      reason: `File type "${file.type}" is not accepted by the ${endpoint} endpoint.`,
    };
  }
  return { ok: true };
};

/** The max number of files that may ride on one message for the endpoint. */
export const fileCountLimit = (config: FileConfig, endpoint: string): number =>
  endpointFileConfig(config, endpoint).fileLimit ?? 10;
