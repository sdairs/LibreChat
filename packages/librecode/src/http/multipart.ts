import { userAgent } from './client.js';

/**
 * A minimal fetch-based multipart POST. The data-provider upload helper is
 * browser-shaped (relies on the SPA's cookie session); this sends the token as a
 * bearer and a browser-shaped User-Agent, mirroring the rest of the client. Node
 * 24's global `FormData`/`Blob` build the body; fetch sets the boundary header.
 */
export const postMultipart = async <TResponse>(
  baseURL: string,
  token: string,
  path: string,
  file: {
    content: Buffer | string;
    filename: string;
    contentType: string;
    field?: string;
    fields?: Record<string, string>;
  },
): Promise<TResponse> => {
  const form = new FormData();
  const bytes =
    typeof file.content === 'string'
      ? new TextEncoder().encode(file.content)
      : Uint8Array.from(file.content);
  for (const [key, value] of Object.entries(file.fields ?? {})) {
    form.append(key, value);
  }
  form.append(file.field ?? 'file', new Blob([bytes], { type: file.contentType }), file.filename);

  const response = await fetch(`${baseURL}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': userAgent },
    body: form,
  });

  const text = await response.text();
  if (!response.ok) {
    let message = text;
    try {
      const parsed = JSON.parse(text) as { message?: string; error?: string };
      message = parsed.message ?? parsed.error ?? text;
    } catch {
      /* keep raw text */
    }
    throw new Error(`HTTP ${response.status}: ${message}`);
  }
  return (text ? JSON.parse(text) : {}) as TResponse;
};
