import type { MinimalConversation, TConfig, TEndpointsConfig } from 'librechat-data-provider';

import { getEndpoints, getModels, getStartupConfig } from './bootstrap/service.js';
import { getMessages, listConversations } from './conversations/service.js';
import { createHttpClient } from './http/client.js';
import { resolveEnv } from './config/env.js';
import { login } from './auth/login.js';

const line = (label: string, value: string | number): void => {
  process.stdout.write(`  ${label}: ${value}\n`);
};

const heading = (text: string): void => {
  process.stdout.write(`\n${text}\n`);
};

const offerableEndpoints = (endpoints: TEndpointsConfig): Array<[string, TConfig]> => {
  if (!endpoints) {
    return [];
  }

  const entries: Array<[string, TConfig]> = [];
  for (const [name, config] of Object.entries(endpoints)) {
    if (config) {
      entries.push([name, config]);
    }
  }

  return entries.sort((a, b) => a[1].order - b[1].order);
};

const run = async (): Promise<void> => {
  const env = resolveEnv();
  const client = createHttpClient(env.baseURL);
  line('baseURL', env.baseURL);

  heading('1. Auth (POST /api/auth/login)');
  const { user } = await login(client, { email: env.email, password: env.password });
  line('user.id', user.id);
  line('user.email', user.email);

  heading('2. Bootstrap (GET /api/config, /api/endpoints, /api/models)');
  const config = await getStartupConfig(client);
  line('appTitle', config.appTitle ?? '(none)');
  line('registrationEnabled', String(config.registrationEnabled ?? false));

  const endpoints = await getEndpoints(client);
  const available = offerableEndpoints(endpoints);
  line(
    'availableEndpoints',
    available.length === 0 ? '(none)' : available.map(([name]) => name).join(', '),
  );

  const models = await getModels(client);
  heading('   model counts per endpoint');
  for (const [name, list] of Object.entries(models)) {
    line(name, `${list.length} model(s)`);
  }

  heading('3. Conversations (GET /api/convos?limit=25)');
  const { conversations, nextCursor } = await listConversations(client, { limit: 25 });
  line('conversationCount', conversations.length);
  line('nextCursor', nextCursor ?? '(null)');

  if (conversations.length === 0) {
    heading('No conversations found — skipping message fetch.');
    return;
  }

  const recent: MinimalConversation = conversations[0];
  heading('4. Messages (GET /api/messages/:conversationId) for most recent conversation');
  line('conversationId', recent.conversationId ?? '(none)');
  line('title', recent.title ?? '(untitled)');

  if (!recent.conversationId) {
    heading('Most recent conversation has no id — skipping message fetch.');
    return;
  }

  const messages = await getMessages(client, recent.conversationId);
  line('messageCount', messages.length);
};

run()
  .then(() => {
    process.stdout.write('\nSmoke completed successfully.\n');
  })
  .catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`\nSmoke failed: ${detail}\n`);
    process.exitCode = 1;
  });
