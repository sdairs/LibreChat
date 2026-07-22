import axios from 'axios';

import type { AxiosInstance, AxiosRequestConfig } from 'axios';

export interface HttpClient {
  readonly baseURL: string;
  setToken(token: string): void;
  clearToken(): void;
  get<TResponse>(url: string, config?: AxiosRequestConfig): Promise<TResponse>;
  post<TResponse, TBody>(url: string, body: TBody, config?: AxiosRequestConfig): Promise<TResponse>;
}

export const createHttpClient = (baseURL: string): HttpClient => {
  const instance: AxiosInstance = axios.create({ baseURL, withCredentials: true });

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

  return { baseURL, setToken, clearToken, get, post };
};
