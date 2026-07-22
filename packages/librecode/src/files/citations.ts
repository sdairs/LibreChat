import { Tools } from 'librechat-data-provider';

import type { TAttachment, SearchResultData } from 'librechat-data-provider';

const MAX_SOURCES = 6;

/**
 * Runtime shape of a `file_search` citation source. The data-provider types
 * `attachment[Tools.file_search]` as `SearchResultData`, but the server emits
 * `{ sources: FileSource[] }` — the SPA narrows the same way (RetrievalCall).
 */
interface FileSource {
  fileId: string;
  fileName: string;
  relevance: number;
  pages?: number[];
}

/**
 * A `file_search` attachment carrying the runtime `{ sources }` payload the
 * server actually emits (which the typed `SearchResultData` field omits).
 * Accepting this alongside `TAttachment` lets callers pass real attachments and
 * synthesized file-search rows without an `unknown` cast.
 */
export interface FileCitationAttachment {
  type: Tools.file_search;
  messageId: string;
  toolCallId: string;
  conversationId?: string;
  [Tools.file_search]?: { sources?: FileSource[] };
}

const webSources = (data?: SearchResultData): string[] => {
  if (!data) {
    return [];
  }
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const ref of data.references ?? []) {
    if (ref.link && !seen.has(ref.link)) {
      seen.add(ref.link);
      lines.push(`${ref.title ?? ref.link} — ${ref.link}`);
    }
  }
  for (const item of data.organic ?? []) {
    if (item.link && !seen.has(item.link)) {
      seen.add(item.link);
      lines.push(`${item.title ?? item.link} — ${item.link}`);
    }
  }
  return lines;
};

const fileSources = (sources: FileSource[]): string[] => {
  const deduped = new Map<string, FileSource>();
  for (const source of sources) {
    const existing = deduped.get(source.fileId);
    if (!existing || (source.relevance ?? 0) > (existing.relevance ?? 0)) {
      deduped.set(source.fileId, source);
    }
  }
  return [...deduped.values()]
    .sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0))
    .map((source) => {
      const pages =
        source.pages && source.pages.length > 0 ? ` (p. ${source.pages.join(', ')})` : '';
      return `${source.fileName}${pages}`;
    });
};

/**
 * Renders a web/file-search citation attachment as a compact, indented sources
 * block for the transcript. Returns `null` when the attachment carries no
 * citations. Pure — the caller prints the lines.
 */
export const renderCitations = (
  attachment: TAttachment | FileCitationAttachment,
): string | null => {
  if (attachment.type === Tools.web_search) {
    const lines = webSources(attachment[Tools.web_search]);
    return formatBlock('web sources', lines);
  }
  if (attachment.type === Tools.file_search) {
    const raw = attachment[Tools.file_search];
    const sources = raw && 'sources' in raw ? (raw.sources ?? []) : [];
    return formatBlock('file sources', fileSources(sources));
  }
  return null;
};

const formatBlock = (heading: string, sources: string[]): string | null => {
  if (sources.length === 0) {
    return null;
  }
  const shown = sources.slice(0, MAX_SOURCES).map((line, index) => `  ${index + 1}. ${line}`);
  const more = sources.length > MAX_SOURCES ? [`  …and ${sources.length - MAX_SOURCES} more`] : [];
  return [`${heading}:`, ...shown, ...more].join('\n');
};
