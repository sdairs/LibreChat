import { resolve } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';

import { resolveSession } from '../session.js';
import {
  getConversation,
  getMessages,
  listConversations,
  importConversationFile,
  serializeConversation,
} from '../conversations/service.js';

export interface TransferOptions {
  profileName?: string;
  out?: string;
}

const write = (text: string): void => void process.stdout.write(text);

/**
 * `librecode import <file.json>` — POST the file to the multipart import route.
 * Supported formats (auto-detected server-side): LibreChat, ChatGPT, Claude,
 * ChatbotUI v1 JSON exports. The route regenerates all ids and returns no ids,
 * so we refresh the list afterward and surface the newest conversation.
 */
export const importCommand = async (file: string, options: TransferOptions): Promise<void> => {
  if (!file) {
    throw new Error('Usage: librecode import <file.json>');
  }
  const path = resolve(file);
  const content = readFileSync(path, 'utf8');
  const session = await resolveSession({ profileName: options.profileName });

  const result = await importConversationFile(
    session.baseURL,
    session.token,
    path.split('/').pop() ?? 'import.json',
    content,
  );
  write(`${result.message ?? 'Imported.'}\n`);
  write('The import route does not return ids; open it with /resume in the chat TUI.\n');
};

/**
 * `librecode export [conversationId] [--out <path>]` — serialize a conversation
 * and its messages to round-trippable LibreChat JSON (flat form). With no id,
 * exports the most recently updated conversation.
 */
export const exportCommand = async (
  conversationId: string | undefined,
  options: TransferOptions,
): Promise<void> => {
  const session = await resolveSession({ profileName: options.profileName });

  let targetId = conversationId;
  if (!targetId) {
    const { conversations } = await listConversations(session.client, {
      limit: 1,
      sortBy: 'updatedAt',
      sortDirection: 'desc',
    });
    targetId = conversations[0]?.conversationId ?? undefined;
    if (!targetId) {
      throw new Error('No conversations to export.');
    }
  }

  const [convo, messages] = await Promise.all([
    getConversation(session.client, targetId),
    getMessages(session.client, targetId),
  ]);
  const doc = serializeConversation(convo, messages);

  const slug =
    (convo.title ?? convo.conversationId ?? 'conversation')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'conversation';
  const path = options.out ? resolve(options.out) : resolve(process.cwd(), `${slug}.json`);

  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  write(`Exported ${messages.length} messages from "${convo.title ?? targetId}" to ${path}\n`);
  write(`Re-import with: librecode import ${path}\n`);
};
