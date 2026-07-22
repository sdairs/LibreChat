import { homedir } from 'node:os';
import { join, basename } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

import type { TFile, TAttachment } from 'librechat-data-provider';

import { userAgent } from '../http/client.js';
import { routes } from '../http/routes.js';

/**
 * The directory generated images and code outputs are saved to. Honors
 * `XDG_DOWNLOAD_DIR`, else `~/Downloads`, then a `librecode` subdir; created on
 * first use.
 */
export const downloadDir = (): string => {
  const xdg = process.env.XDG_DOWNLOAD_DIR?.trim();
  const base = xdg ? xdg : join(homedir(), 'Downloads');
  const dir = join(base, 'librecode');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
};

interface FetchTarget {
  url: string;
  bearer: boolean;
}

/**
 * Resolves how to fetch a file's bytes given its stored `filepath`:
 * - absolute URL (S3/blob) → fetch directly, no bearer;
 * - code-interpreter output path → JWT-authed code route;
 * - anything else with a file_id → the JWT-authed stream route (works for
 *   `/images/...` regardless of `secureImageLinks`).
 */
const resolveTarget = (
  baseURL: string,
  userId: string,
  file: Partial<TFile>,
): FetchTarget | null => {
  const filepath = file.filepath ?? '';
  if (/^https?:\/\//i.test(filepath)) {
    return { url: filepath, bearer: false };
  }
  if (filepath.startsWith('/api/files/code/download/')) {
    return { url: `${baseURL}${filepath}`, bearer: true };
  }
  if (file.file_id) {
    return { url: `${baseURL}${routes.fileDownload(userId, file.file_id)}`, bearer: true };
  }
  if (filepath) {
    return { url: `${baseURL}${filepath}`, bearer: true };
  }
  return null;
};

const parseMetadataName = (header: string | null): string | null => {
  if (!header) {
    return null;
  }
  try {
    const parsed = JSON.parse(decodeURIComponent(header)) as { filename?: string };
    return parsed.filename ?? null;
  } catch {
    return null;
  }
};

const uniquePath = (dir: string, filename: string): string => {
  const safe = basename(filename) || 'download';
  let candidate = join(dir, safe);
  if (!existsSync(candidate)) {
    return candidate;
  }
  const dot = safe.lastIndexOf('.');
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  for (let n = 1; ; n += 1) {
    candidate = join(dir, `${stem}-${n}${ext}`);
    if (!existsSync(candidate)) {
      return candidate;
    }
  }
};

/**
 * Downloads a file/attachment to a target directory. Returns the absolute path
 * written, honoring the server's `X-File-Metadata` filename when present.
 */
export const downloadToDir = async (
  baseURL: string,
  token: string,
  userId: string,
  file: Partial<TFile>,
  dir: string,
): Promise<string> => {
  const target = resolveTarget(baseURL, userId, file);
  if (!target) {
    throw new Error('file has no downloadable path');
  }
  const headers: Record<string, string> = { 'User-Agent': userAgent };
  if (target.bearer) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(target.url, { headers, redirect: 'follow' });
  if (!response.ok) {
    throw new Error(
      `HTTP ${response.status} downloading ${file.filename ?? file.file_id ?? 'file'}`,
    );
  }
  const name =
    parseMetadataName(response.headers.get('x-file-metadata')) ??
    file.filename ??
    file.file_id ??
    'download';
  const path = uniquePath(dir, name);
  const bytes = Buffer.from(await response.arrayBuffer());
  writeFileSync(path, bytes);
  return path;
};

/** True when an attachment carries a file we should save to disk (image/code output). */
export const isDownloadableAttachment = (attachment: TAttachment): boolean =>
  'file_id' in attachment &&
  typeof (attachment as Partial<TFile>).filepath === 'string' &&
  (attachment as Partial<TFile>).filepath !== '';
