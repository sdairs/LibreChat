export const routes = {
  login: '/api/auth/login',
  twoFactorVerifyTemp: '/api/auth/2fa/verify-temp',
  user: '/api/user',
  pat: '/api/auth/pat',
  patCurrent: '/api/auth/pat/current',
  patById: (id: string): string => `/api/auth/pat/${encodeURIComponent(id)}`,
  config: '/api/config',
  endpoints: '/api/endpoints',
  models: '/api/models',
  convos: '/api/convos',
  convoById: (id: string): string => `/api/convos/${encodeURIComponent(id)}`,
  genTitle: (conversationId: string): string =>
    `/api/convos/gen_title/${encodeURIComponent(conversationId)}`,
  messages: (conversationId: string): string =>
    `/api/messages/${encodeURIComponent(conversationId)}`,
  agentsAbort: '/api/agents/chat/abort',
  agentsActive: '/api/agents/chat/active',
  agentsStatus: (conversationId: string): string =>
    `/api/agents/chat/status/${encodeURIComponent(conversationId)}`,
  agentsStream: (streamId: string, resume = false): string => {
    const base = `/api/agents/chat/stream/${encodeURIComponent(streamId)}`;
    return resume ? `${base}?resume=true` : base;
  },
} as const;
