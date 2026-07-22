import { EToolResources } from 'librechat-data-provider';

import type { TFile } from 'librechat-data-provider';
import type { PickerItem } from '../tui/picker.js';

/** The user's intent for an attached file, mapped to an upload `tool_resource`. */
export interface AttachIntent {
  key: string;
  label: string;
  description: string;
  /** `undefined` for a plain vision image (no tool_resource on the images route). */
  toolResource?: EToolResources;
  /** Whether the file must upload via `/api/files/images` (dims required). */
  image: boolean;
}

const VISION: AttachIntent = {
  key: 'vision',
  label: 'Vision image',
  description: 'Send the image for the model to see (default for images)',
  image: true,
};

const NON_IMAGE_INTENTS: AttachIntent[] = [
  {
    key: 'file_search',
    label: 'File search (RAG)',
    description: 'Embed for retrieval — needs rag_api + agent file_search capability',
    toolResource: EToolResources.file_search,
    image: false,
  },
  {
    key: 'context',
    label: 'Context (OCR / text)',
    description: 'Extract text server-side and inline it into the prompt',
    toolResource: EToolResources.context,
    image: false,
  },
  {
    key: 'execute_code',
    label: 'Code file',
    description: 'Make available to the code interpreter sandbox',
    toolResource: EToolResources.execute_code,
    image: false,
  },
  {
    key: 'attach',
    label: 'Plain attachment',
    description: 'Upload and attach without server-side processing',
    image: false,
  },
];

const IMAGE_TOOL_INTENTS: AttachIntent[] = [
  {
    key: 'context',
    label: 'Context (OCR)',
    description: 'Extract text from the image server-side instead of vision',
    toolResource: EToolResources.context,
    image: false,
  },
  {
    key: 'file_search',
    label: 'File search (RAG)',
    description:
      'Embed for retrieval (image content is not embeddable — usually not what you want)',
    toolResource: EToolResources.file_search,
    image: false,
  },
];

/** The intent picker rows for a file, with the sensible default listed first. */
export const attachIntentOptions = (isImage: boolean): PickerItem<AttachIntent>[] => {
  const intents = isImage ? [VISION, ...IMAGE_TOOL_INTENTS] : NON_IMAGE_INTENTS;
  return intents.map((intent) => ({
    value: intent.key,
    label: intent.label,
    description: intent.description,
    data: intent,
  }));
};

/** The minimal file partial the chat POST expects in its `files` array (§1.7). */
export const toMessageFile = (file: TFile): Partial<TFile> => ({
  file_id: file.file_id,
  filepath: file.filepath,
  type: file.type,
  height: file.height,
  width: file.width,
});

const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  js: 'text/javascript',
  ts: 'text/plain',
  py: 'text/x-python',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** Best-effort MIME type from a filename extension; octet-stream otherwise. */
export const guessContentType = (filename: string): string => {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
};

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
