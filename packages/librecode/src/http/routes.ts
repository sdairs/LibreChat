export const routes = {
  login: '/api/auth/login',
  config: '/api/config',
  endpoints: '/api/endpoints',
  models: '/api/models',
  convos: '/api/convos',
  convoById: (id: string): string => `/api/convos/${encodeURIComponent(id)}`,
  messages: (conversationId: string): string =>
    `/api/messages/${encodeURIComponent(conversationId)}`,
} as const;
