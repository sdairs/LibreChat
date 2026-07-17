import { and, asc, eq } from 'drizzle-orm';
import { buildTree } from 'librechat-data-provider';

import type { TMessage } from 'librechat-data-provider';
import type { TestDb } from '~/testing';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { messages } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let userId: string;
let conversationId: string;

interface MessageSpec {
  localId: string;
  parentLocalId: string | null;
  text: string;
  createdAt: Date;
}

/** Inserts messages directly into the PG `messages` table, mapping local ids to real uuids. */
async function insertMessages(specs: MessageSpec[]): Promise<Map<string, string>> {
  const idByLocal = new Map<string, string>();
  for (const spec of specs) {
    idByLocal.set(spec.localId, newId());
  }
  await t.db.insert(messages).values(
    specs.map((spec) => ({
      id: newId(),
      messageId: idByLocal.get(spec.localId) as string,
      conversationId,
      userId,
      parentMessageId: spec.parentLocalId ? (idByLocal.get(spec.parentLocalId) as string) : null,
      text: spec.text,
      isCreatedByUser: false,
      error: false,
      unfinished: false,
      createdAt: spec.createdAt,
      updatedAt: spec.createdAt,
      tenantId: getInsertTenantId(),
    })),
  );
  return idByLocal;
}

/** Reads the conversation's messages ordered by `created_at` and returns the built tree + rows. */
async function readTree(): Promise<{
  tree: ReturnType<typeof buildTree>;
  rows: Array<{ messageId: string; parentMessageId: string | null; text: string | null }>;
}> {
  const rows = await t.db
    .select({
      messageId: messages.messageId,
      parentMessageId: messages.parentMessageId,
      text: messages.text,
      conversationId: messages.conversationId,
    })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.userId, userId)))
    .orderBy(asc(messages.createdAt));
  const tree = buildTree({ messages: rows as TMessage[] });
  return { tree, rows };
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  userId = await seedUser(t.db);
  conversationId = newId();
});

describe('Conversation Structure Tests', () => {
  test('Conversation folding/corrupting with inconsistent timestamps', async () => {
    await insertMessages([
      {
        localId: 'message0',
        parentLocalId: null,
        text: 'Message 0',
        createdAt: new Date('2023-01-01T00:00:00Z'),
      },
      {
        localId: 'message1',
        parentLocalId: 'message0',
        text: 'Message 1',
        createdAt: new Date('2023-01-01T00:02:00Z'),
      },
      // Earlier than its parent — sorts before it, so the tree folds.
      {
        localId: 'message2',
        parentLocalId: 'message1',
        text: 'Message 2',
        createdAt: new Date('2023-01-01T00:01:00Z'),
      },
      {
        localId: 'message3',
        parentLocalId: 'message1',
        text: 'Message 3',
        createdAt: new Date('2023-01-01T00:03:00Z'),
      },
      {
        localId: 'message4',
        parentLocalId: 'message2',
        text: 'Message 4',
        createdAt: new Date('2023-01-01T00:04:00Z'),
      },
    ]);

    const { tree } = await readTree();
    expect(tree!.length).toBeGreaterThan(1);
  });

  test('Fix: Conversation structure maintained with more than 16 messages', async () => {
    const specs: MessageSpec[] = Array.from({ length: 20 }, (_, i) => ({
      localId: `message${i}`,
      parentLocalId: i === 0 ? null : `message${i - 1}`,
      text: `Message ${i}`,
      createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000),
    }));
    await insertMessages(specs);

    const { tree } = await readTree();
    expect(tree!.length).toBe(1);
    let currentNode = tree![0];
    for (let i = 1; i < 20; i++) {
      expect(currentNode.children!.length).toBe(1);
      currentNode = currentNode.children![0];
      expect(currentNode.text).toBe(`Message ${i}`);
    }
    expect(currentNode.children!.length).toBe(0);
  });

  test('Simulate ordering issue with more than 16 messages and close timestamps', async () => {
    const base = Date.UTC(2026, 0, 1);
    const specs: MessageSpec[] = Array.from({ length: 20 }, (_, i) => ({
      localId: `message${i}`,
      parentLocalId: i === 0 ? null : `message${i - 1}`,
      text: `Message ${i}`,
      createdAt: new Date(base + (i % 2 === 0 ? i : -i)),
    }));
    await insertMessages(specs);

    const { tree } = await readTree();
    expect(tree!.length).toBeGreaterThan(1);
  });

  test('Fix: Preserve order with more than 16 messages by maintaining timestamps', async () => {
    const specs: MessageSpec[] = Array.from({ length: 20 }, (_, i) => ({
      localId: `message${i}`,
      parentLocalId: i === 0 ? null : `message${i - 1}`,
      text: `Message ${i}`,
      createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000),
    }));
    await insertMessages(specs);

    const { tree } = await readTree();
    expect(tree!.length).toBe(1);
    let currentNode = tree![0];
    for (let i = 1; i < 20; i++) {
      expect(currentNode.children!.length).toBe(1);
      currentNode = currentNode.children![0];
      expect(currentNode.text).toBe(`Message ${i}`);
    }
    expect(currentNode.children!.length).toBe(0);
  });

  test('Random order dates between parent and children messages', async () => {
    const idByLocal = await insertMessages([
      {
        localId: 'parent',
        parentLocalId: null,
        text: 'Parent Message',
        createdAt: new Date('2023-01-01T00:00:00Z'),
      },
      {
        localId: 'child1',
        parentLocalId: 'parent',
        text: 'Child Message 1',
        createdAt: new Date('2023-01-01T00:01:00Z'),
      },
      {
        localId: 'child2',
        parentLocalId: 'parent',
        text: 'Child Message 2',
        createdAt: new Date('2023-01-01T00:02:00Z'),
      },
      {
        localId: 'grandchild1',
        parentLocalId: 'child1',
        text: 'Grandchild Message 1',
        createdAt: new Date('2023-01-01T00:03:00Z'),
      },
    ]);

    const { tree, rows } = await readTree();

    expect(rows.length).toBe(4);
    const parentMsg = rows.find((m) => m.messageId === idByLocal.get('parent'));
    expect(parentMsg!.parentMessageId).toBeNull();
    const childMsg1 = rows.find((m) => m.messageId === idByLocal.get('child1'));
    expect(childMsg1!.parentMessageId).toBe(idByLocal.get('parent'));

    expect(tree!.length).toBe(1);
    expect(tree![0].messageId).toBe(idByLocal.get('parent'));
    expect(tree![0].children!.length).toBe(2);
  });
});
