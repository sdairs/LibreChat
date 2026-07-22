import axios, { isAxiosError } from 'axios';

import type { AxiosInstance, AxiosRequestConfig } from 'axios';

/**
 * The agents router gates every request through `uaParser`
 * (`api/server/middleware/uaParser.js`), which rejects any caller whose
 * User-Agent is not recognized as a browser with a `403 Illegal request`. A
 * Node client must therefore present a browser-shaped User-Agent on both its
 * axios requests and its fetch-based SSE stream.
 */
export const userAgent =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * Default per-request timeout. A hung POST must not wedge the TUI forever;
 * 30s clears the slowest documented request (the `gen_title` call blocks with
 * backoff for ~20s per contract.md) while still bounding a dead connection.
 * Callers with different needs pass a per-call `timeout` in the axios config.
 */
export const DEFAULT_TIMEOUT_MS = 30_000;

export interface HttpClient {
  readonly baseURL: string;
  setToken(token: string): void;
  clearToken(): void;
  get<TResponse>(url: string, config?: AxiosRequestConfig): Promise<TResponse>;
  post<TResponse, TBody>(url: string, body: TBody, config?: AxiosRequestConfig): Promise<TResponse>;
  put<TResponse, TBody>(url: string, body: TBody, config?: AxiosRequestConfig): Promise<TResponse>;
  patch<TResponse, TBody>(
    url: string,
    body: TBody,
    config?: AxiosRequestConfig,
  ): Promise<TResponse>;
  del<TResponse>(url: string, config?: AxiosRequestConfig): Promise<TResponse>;
}

/** The HTTP status of a failed request, or undefined for non-HTTP failures. */
export const httpStatus = (error: unknown): number | undefined =>
  isAxiosError(error) ? error.response?.status : undefined;

export const createHttpClient = (baseURL: string): HttpClient => {
  const instance: AxiosInstance = axios.create({
    baseURL,
    withCredentials: true,
    timeout: DEFAULT_TIMEOUT_MS,
  });
  instance.defaults.headers.common['User-Agent'] = userAgent;

  const setToken = (token: string): void => {
    instance.defaults.headers.common.Authorization = `Bearer ${token}`;
  };

  const clearToken = (): void => {
    delete instance.defaults.headers.common.Authorization;
  };

  const get = async <TResponse>(url: string, config?: AxiosRequestConfig): Promise<TResponse> => {
    const response = await instance.get<TResponse>(url, config);
    return response.data;
  };

  const post = async <TResponse, TBody>(
    url: string,
    body: TBody,
    config?: AxiosRequestConfig,
  ): Promise<TResponse> => {
    const response = await instance.post<TResponse>(url, body, config);
    return response.data;
  };

  const put = async <TResponse, TBody>(
    url: string,
    body: TBody,
    config?: AxiosRequestConfig,
  ): Promise<TResponse> => {
    const response = await instance.put<TResponse>(url, body, config);
    return response.data;
  };

  const patch = async <TResponse, TBody>(
    url: string,
    body: TBody,
    config?: AxiosRequestConfig,
  ): Promise<TResponse> => {
    const response = await instance.patch<TResponse>(url, body, config);
    return response.data;
  };

  const del = async <TResponse>(url: string, config?: AxiosRequestConfig): Promise<TResponse> => {
    const response = await instance.delete<TResponse>(url, config);
    return response.data;
  };

  return { baseURL, setToken, clearToken, get, post, put, patch, del };
};
