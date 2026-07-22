import { randomUUID } from 'node:crypto';

import type {
  TFile,
  BatchFile,
  TFileUpload,
  EToolResources,
  TFilesUsageResponse,
  DeleteFilesResponse,
} from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { postMultipart } from '../http/multipart.js';
import { routes } from '../http/routes.js';

export interface UploadRequest {
  content: Buffer;
  filename: string;
  contentType: string;
  endpoint: string;
  endpointType?: string;
  /** Set for image (vision) uploads — routes to `/api/files/images`. */
  width?: number;
  height?: number;
  toolResource?: EToolResources;
  conversationId?: string | null;
  agentId?: string;
  isTemporary?: boolean;
}

export interface UploadOutcome {
  file: TFileUpload;
  fileId: string;
}

/**
 * Uploads one chat attachment. The client generates the `file_id` (echoed back
 * as `temp_file_id`); the presence of `width`+`height` selects the images route
 * (§1.1). The server re-derives the tool_resource tag at run time, but the
 * upload-time `tool_resource` decides the server-side processing (§1.4).
 */
export const uploadFile = async (
  baseURL: string,
  token: string,
  request: UploadRequest,
): Promise<UploadOutcome> => {
  const fileId = randomUUID();
  const isImage = request.width !== undefined && request.height !== undefined;
  const fields: Record<string, string> = {
    endpoint: request.endpoint,
    endpointType: request.endpointType ?? '',
    file_id: fileId,
    message_file: 'true',
  };
  if (isImage) {
    fields.width = String(request.width);
    fields.height = String(request.height);
  }
  if (request.toolResource) {
    fields.tool_resource = request.toolResource;
  }
  if (request.conversationId) {
    fields.conversationId = request.conversationId;
  }
  if (request.agentId) {
    fields.agent_id = request.agentId;
  }
  if (request.isTemporary) {
    fields.isTemporary = 'true';
  }

  const file = await postMultipart<TFileUpload>(
    baseURL,
    token,
    isImage ? routes.filesImages : routes.files,
    {
      content: request.content,
      filename: encodeURIComponent(request.filename),
      contentType: request.contentType,
      field: 'file',
      fields,
    },
  );
  return { file, fileId };
};

/** `GET /api/files` — every file owned by the user (S3 URLs are refreshed server-side). */
export const listFiles = (client: HttpClient): Promise<TFile[]> =>
  client.get<TFile[]>(routes.files);

/** `GET /api/files/agent/:agent_id` — files linked to an agent's tool_resources. */
export const listAgentFiles = (client: HttpClient, agentId: string): Promise<TFile[]> =>
  client.get<TFile[]>(routes.filesAgent(agentId));

/** Maps a full file record to the `BatchFile` entry the DELETE body requires. */
export const toBatchFile = (file: TFile): BatchFile => ({
  file_id: file.file_id,
  filepath: file.filepath,
  embedded: file.embedded,
  source: file.source ?? file.filterSource ?? ('local' as BatchFile['source']),
  storageRegion: file.storageRegion,
  storageKey: file.storageKey,
});

/**
 * `DELETE /api/files`. With `agent_id`+`tool_resource` this only UNLINKS from
 * the agent (files survive); without them it deletes owned files outright and
 * cascades to storage + the vector DB (§3).
 */
export const deleteFiles = (
  client: HttpClient,
  files: TFile[],
  options: { agentId?: string; toolResource?: EToolResources } = {},
): Promise<DeleteFilesResponse> =>
  client.del<DeleteFilesResponse>(routes.files, {
    data: {
      files: files.map(toBatchFile),
      agent_id: options.agentId,
      tool_resource: options.toolResource,
    },
  });

/** `POST /api/files/usage` — best-effort keep-alive for queued uploads (§1.8). */
export const touchUsage = (client: HttpClient, fileIds: string[]): Promise<TFilesUsageResponse> =>
  client.post<TFilesUsageResponse, { file_ids: string[] }>(routes.filesUsage, {
    file_ids: fileIds,
  });
