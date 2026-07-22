/**
 * Node-safe API path registry for the CLI. Deliberately distinct from
 * data-provider's `api-endpoints.ts`: that module resolves a `BASE_URL` from a
 * browser `<base>` element and exposes builders with SPA-shaped, object-based
 * signatures. Here we need plain, relative `/api/...` strings with CLI-shaped
 * arguments and endpoints the SPA never calls (PAT, agents chat steer/resume,
 * tags-by-convo). Consolidating onto the browser builders would pull a
 * document/BASE_URL dependency into the Node client for no behavioral gain, so
 * the two registries intentionally stay separate. Keep this in sync with
 * `packages/data-provider/src/api-endpoints.ts` when server routes change.
 */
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
  convosArchive: '/api/convos/archive',
  convosPin: '/api/convos/pin',
  convosUpdate: '/api/convos/update',
  convosAll: '/api/convos/all',
  convosFork: '/api/convos/fork',
  convosDuplicate: '/api/convos/duplicate',
  convosImport: '/api/convos/import',
  genTitle: (conversationId: string): string =>
    `/api/convos/gen_title/${encodeURIComponent(conversationId)}`,
  messages: (conversationId: string): string =>
    `/api/messages/${encodeURIComponent(conversationId)}`,
  messagesSearch: (query: string): string => `/api/messages?search=${encodeURIComponent(query)}`,
  searchEnable: '/api/search/enable',
  tags: '/api/tags',
  tagByName: (tag: string): string => `/api/tags/${encodeURIComponent(tag)}`,
  tagsForConvo: (conversationId: string): string =>
    `/api/tags/convo/${encodeURIComponent(conversationId)}`,
  share: '/api/share',
  shareByConvo: (conversationId: string): string =>
    `/api/share/${encodeURIComponent(conversationId)}`,
  shareLinkForConvo: (conversationId: string): string =>
    `/api/share/link/${encodeURIComponent(conversationId)}`,
  shareById: (shareId: string): string => `/api/share/${encodeURIComponent(shareId)}`,
  files: '/api/files',
  filesImages: '/api/files/images',
  filesConfig: '/api/files/config',
  filesUsage: '/api/files/usage',
  filesAgent: (agentId: string): string => `/api/files/agent/${encodeURIComponent(agentId)}`,
  fileDownload: (userId: string, fileId: string): string =>
    `/api/files/download/${encodeURIComponent(userId)}/${encodeURIComponent(fileId)}`,
  fileCodeDownload: (sessionId: string, fileId: string): string =>
    `/api/files/code/download/${encodeURIComponent(sessionId)}/${encodeURIComponent(fileId)}`,
  keys: '/api/keys',
  keyByName: (name: string): string => `/api/keys/${encodeURIComponent(name)}`,
  keyQuery: (name: string): string => `/api/keys?name=${encodeURIComponent(name)}`,
  presets: '/api/presets',
  presetsDelete: '/api/presets/delete',
  agents: '/api/agents',
  agentById: (id: string): string => `/api/agents/${encodeURIComponent(id)}`,
  agentExpanded: (id: string): string => `/api/agents/${encodeURIComponent(id)}/expanded`,
  agentVersions: (id: string): string => `/api/agents/${encodeURIComponent(id)}/versions`,
  agentDuplicate: (id: string): string => `/api/agents/${encodeURIComponent(id)}/duplicate`,
  agentRevert: (id: string): string => `/api/agents/${encodeURIComponent(id)}/revert`,
  agentActions: '/api/agents/actions',
  agentActionsForAgent: (agentId: string): string =>
    `/api/agents/actions/${encodeURIComponent(agentId)}`,
  agentActionById: (agentId: string, actionId: string): string =>
    `/api/agents/actions/${encodeURIComponent(agentId)}/${encodeURIComponent(actionId)}`,
  balance: '/api/balance',
  agentsAbort: '/api/agents/chat/abort',
  agentsResume: '/api/agents/chat/resume',
  agentsSteer: '/api/agents/chat/steer',
  agentsSteerCancel: '/api/agents/chat/steer/cancel',
  agentsActive: '/api/agents/chat/active',
  agentsStatus: (conversationId: string): string =>
    `/api/agents/chat/status/${encodeURIComponent(conversationId)}`,
  agentsStream: (streamId: string, resume = false): string => {
    const base = `/api/agents/chat/stream/${encodeURIComponent(streamId)}`;
    return resume ? `${base}?resume=true` : base;
  },
  agentsToolCalls: (conversationId: string): string =>
    `/api/agents/tools/calls?conversationId=${encodeURIComponent(conversationId)}`,
  toolAuth: (toolId: string): string => `/api/agents/tools/${encodeURIComponent(toolId)}/auth`,
  prompts: '/api/prompts',
  promptGroups: '/api/prompts/groups',
  promptGroupById: (id: string): string => `/api/prompts/groups/${encodeURIComponent(id)}`,
  promptGroupUse: (id: string): string => `/api/prompts/groups/${encodeURIComponent(id)}/use`,
  categories: '/api/categories',
  memories: '/api/memories',
  memoryByKey: (key: string, agentId?: string): string =>
    `/api/memories/${encodeURIComponent(key)}${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`,
  memoryPreferences: '/api/memories/preferences',
  roleByName: (roleName: string): string => `/api/roles/${encodeURIComponent(roleName)}`,
  userPlugins: '/api/user/plugins',
  mcpTools: '/api/mcp/tools',
  mcpConnectionStatus: '/api/mcp/connection/status',
  mcpServerConnectionStatus: (serverName: string): string =>
    `/api/mcp/connection/status/${encodeURIComponent(serverName)}`,
  mcpAuthValues: (serverName: string): string =>
    `/api/mcp/${encodeURIComponent(serverName)}/auth-values`,
  mcpReinitialize: (serverName: string): string =>
    `/api/mcp/${encodeURIComponent(serverName)}/reinitialize`,
  mcpOAuthStatus: (flowId: string): string => `/api/mcp/oauth/status/${encodeURIComponent(flowId)}`,
  mcpOAuthCancel: (serverName: string): string =>
    `/api/mcp/oauth/cancel/${encodeURIComponent(serverName)}`,
} as const;
