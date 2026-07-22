export const DEFAULT_BASE_URL = 'http://localhost:3080';

export interface LibreCodeEnv {
  baseURL: string;
  email: string;
  password: string;
}

export const resolveBaseURL = (): string =>
  process.env.LIBRECODE_BASE_URL?.trim() || DEFAULT_BASE_URL;

export const resolveEnv = (): LibreCodeEnv => {
  const email = process.env.LIBRECODE_EMAIL?.trim();
  const password = process.env.LIBRECODE_PASSWORD;

  if (!email || !password) {
    throw new Error(
      'LIBRECODE_EMAIL and LIBRECODE_PASSWORD must be set (see plans/research/backend-dev.md for the test user).',
    );
  }

  return { baseURL: resolveBaseURL(), email, password };
};
