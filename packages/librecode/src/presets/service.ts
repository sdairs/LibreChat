import type { TPreset } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

export interface DeletePresetResult {
  deletedCount?: number;
  message?: string;
}

export const listPresets = (client: HttpClient): Promise<TPreset[]> =>
  client.get<TPreset[]>(routes.presets);

/** `POST /api/presets` doubles as create + update; the server mints `presetId` when absent. */
export const savePreset = (client: HttpClient, preset: TPreset): Promise<TPreset> =>
  client.post<TPreset, TPreset>(routes.presets, preset);

export const deletePreset = (client: HttpClient, presetId?: string): Promise<DeletePresetResult> =>
  client.post<DeletePresetResult, { presetId?: string }>(routes.presetsDelete, { presetId });
