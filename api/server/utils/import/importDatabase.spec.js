const fs = require('fs');
const path = require('path');
const { Constants } = require('librechat-data-provider');
const { setDbForTests } = require('@librechat/data-schemas');
const { createTestDb, truncateAllTables, seedUser } = require('@librechat/data-schemas/testing');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

jest.mock('~/server/services/Config', () => ({
  getEndpointsConfig: jest.fn().mockResolvedValue({ openAI: { userProvide: false } }),
  getAppConfig: jest.fn().mockResolvedValue({ interfaceConfig: {} }),
}));

jest.mock('~/server/controllers/ModelController', () => ({
  getModelsConfig: jest.fn().mockResolvedValue({ openAI: ['gpt-4o'] }),
}));

const { getImporter } = require('./importers');
const { createImportBatchBuilder } = require('./importBatchBuilder');
const { getConvo, getMessages } = require('~/models');

const readFixture = (name) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '__data__', name), 'utf8'));

let t;

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await truncateAllTables(t);
});

/**
 * Regression for the P2 import bug: real LibreChat exports carry ISO-string `createdAt`/`updatedAt`
 * on every message. Mongoose used to cast them; the PG timestamp binding throws `value.toISOString
 * is not a function` on a raw string. `cloneMessagesWithTimestamps` coerced only `createdAt` and
 * spread the raw `updatedAt`, so `bulkSaveMessages` crashed. This drives the whole import flow
 * (importer -> ImportBatchBuilder -> real PG-backed bulkSaveMessages/bulkSaveConvos) end to end.
 */
describe('LibreChat conversation import (real DAL)', () => {
  /** `librechat-export.json` = recursive tree; `librechat-linear.json` = flat messages array. */
  const fixtures = [
    { name: 'librechat-export.json', expectedMessages: 6 },
    { name: 'librechat-linear.json' },
  ];

  it.each(fixtures)(
    'imports $name with string timestamps without throwing and persists real Dates',
    async ({ name, expectedMessages }) => {
      const jsonData = readFixture(name);
      const userId = await seedUser(t.db);
      const builder = createImportBatchBuilder(userId);
      const importer = getImporter(jsonData);

      await expect(importer(jsonData, userId, () => builder)).resolves.toBeUndefined();

      const conversation = await getConvo(userId, builder.conversationId);
      expect(conversation).toBeTruthy();
      expect(conversation.createdAt).toBeInstanceOf(Date);
      expect(Number.isNaN(conversation.createdAt.getTime())).toBe(false);

      const messages = await getMessages({ user: userId, conversationId: builder.conversationId });
      expect(messages.length).toBeGreaterThan(0);
      if (expectedMessages != null) {
        expect(messages.length).toBe(expectedMessages);
      }
      for (const message of messages) {
        expect(message.createdAt).toBeInstanceOf(Date);
        expect(message.updatedAt).toBeInstanceOf(Date);
        expect(Number.isNaN(message.createdAt.getTime())).toBe(false);
        expect(Number.isNaN(message.updatedAt.getTime())).toBe(false);
      }
    },
  );

  it('preserves the source updatedAt on a message imported from a string timestamp', async () => {
    const jsonData = readFixture('librechat-export.json');
    const rootSource = jsonData.messages[0];
    const userId = await seedUser(t.db);
    const builder = createImportBatchBuilder(userId);

    await getImporter(jsonData)(jsonData, userId, () => builder);

    const messages = await getMessages({ user: userId, conversationId: builder.conversationId });
    const root = messages.find((m) => m.parentMessageId === Constants.NO_PARENT);
    expect(root).toBeTruthy();
    // updatedAt is coerced verbatim (never bumped for ordering), so it must equal the export value.
    expect(root.updatedAt.toISOString()).toBe(new Date(rootSource.updatedAt).toISOString());
  });
});
