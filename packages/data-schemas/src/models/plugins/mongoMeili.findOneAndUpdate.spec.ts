/**
 * `meiliEnabled` is a module-level constant evaluated when `mongoMeili` is first
 * imported, so the MeiliSearch env vars must be set before the plugin module is
 * loaded. The plugin is therefore imported lazily inside `beforeAll`, after the
 * env is set, and the prior values are restored in `afterAll` so this suite does
 * not leak `meiliEnabled: true` into other test files that share the Jest
 * worker's `process.env`.
 *
 * This suite covers the `saveConvo` search-sync path. `saveConvo` issues a
 * `findOneAndUpdate` with `includeResultMetadata: true` (resolving to the raw
 * `{ value, ok, lastErrorObject }` wrapper), unwraps `value`, and then calls
 * `syncConversationToSearch` explicitly. These tests exercise that explicit
 * helper directly (the sync is no longer driven by a mongoose post hook).
 */
import mongoose from 'mongoose';
import { EModelEndpoint } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { SchemaWithMeiliMethods, MeiliSyncableDocument } from '~/models/plugins/mongoMeili';

const MEILI_ENV_KEYS = ['SEARCH', 'MEILI_HOST', 'MEILI_MASTER_KEY'] as const;
const savedMeiliEnv: Partial<Record<(typeof MEILI_ENV_KEYS)[number], string | undefined>> = {};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const mockAddDocuments = jest.fn();
const mockUpdateDocuments = jest.fn();
const mockDeleteDocument = jest.fn();
const mockGetDocument = jest.fn();
const mockIndex = jest.fn().mockReturnValue({
  getRawInfo: jest.fn(),
  updateSettings: jest.fn(),
  addDocuments: mockAddDocuments,
  addDocumentsInBatches: jest.fn(),
  updateDocuments: mockUpdateDocuments,
  deleteDocument: mockDeleteDocument,
  deleteDocuments: jest.fn(),
  getDocument: mockGetDocument,
  getDocuments: jest.fn().mockReturnValue({ results: [] }),
});
jest.mock('meilisearch', () => ({
  MeiliSearch: jest.fn().mockImplementation(() => ({ index: mockIndex })),
}));

describe('syncConversationToSearch (saveConvo path)', () => {
  let mongoServer: MongoMemoryServer;
  let createConversationModel: (typeof import('~/models/convo'))['createConversationModel'];
  let syncConversationToSearch: (typeof import('~/models/plugins/mongoMeili'))['syncConversationToSearch'];
  let conversationModel: SchemaWithMeiliMethods;

  beforeAll(async () => {
    for (const key of MEILI_ENV_KEYS) {
      savedMeiliEnv[key] = process.env[key];
    }
    process.env.SEARCH = 'true';
    process.env.MEILI_HOST = 'foo';
    process.env.MEILI_MASTER_KEY = 'bar';

    ({ createConversationModel } = await import('~/models/convo'));
    ({ syncConversationToSearch } = await import('~/models/plugins/mongoMeili'));
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    conversationModel = createConversationModel(mongoose) as unknown as SchemaWithMeiliMethods;
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
    for (const key of MEILI_ENV_KEYS) {
      if (savedMeiliEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedMeiliEnv[key];
      }
    }
  });

  beforeEach(async () => {
    await conversationModel.deleteMany({});
    mockAddDocuments.mockClear();
    mockUpdateDocuments.mockClear();
    mockDeleteDocument.mockClear();
    mockGetDocument.mockClear();
    mockGetDocument.mockReset();
  });

  const updateTitleAndSync = async (conversationId: string, user: string, title: string) => {
    const result = await conversationModel.findOneAndUpdate(
      { conversationId, user },
      { $set: { title } },
      { new: true, upsert: true, includeResultMetadata: true },
    );
    const doc = (result as unknown as { value: MeiliSyncableDocument | null }).value;
    await syncConversationToSearch(
      conversationModel as unknown as Parameters<typeof syncConversationToSearch>[0],
      doc,
    );
    return doc;
  };

  test('re-indexes the updated title from the unwrapped result document', async () => {
    const conversationId = new mongoose.Types.ObjectId().toString();
    const user = new mongoose.Types.ObjectId().toString();
    await conversationModel.create({
      conversationId,
      user,
      title: 'Original Title',
      endpoint: EModelEndpoint.openAI,
    });
    mockAddDocuments.mockClear();

    await updateTitleAndSync(conversationId, user, 'Renamed Title');

    expect(mockAddDocuments).toHaveBeenCalledWith(
      [expect.objectContaining({ conversationId, title: 'Renamed Title' })],
      { primaryKey: 'conversationId' },
    );
  });

  test('upserting a new conversation via the raw result wrapper indexes it', async () => {
    const conversationId = new mongoose.Types.ObjectId().toString();
    const user = new mongoose.Types.ObjectId().toString();

    await updateTitleAndSync(conversationId, user, 'Fresh Conversation');

    expect(mockAddDocuments).toHaveBeenCalledWith(
      [expect.objectContaining({ conversationId, title: 'Fresh Conversation' })],
      { primaryKey: 'conversationId' },
    );
  });

  test('persists the _meiliIndex flag after indexing via the wrapper', async () => {
    const conversationId = new mongoose.Types.ObjectId().toString();
    const user = new mongoose.Types.ObjectId().toString();

    await updateTitleAndSync(conversationId, user, 'Indexed Conversation');
    await wait(50);

    const storedDoc = await conversationModel.collection.findOne({ conversationId });
    expect(storedDoc?._meiliIndex).toBe(true);
  });

  test('skips re-indexing when the title already matches the MeiliSearch document', async () => {
    const conversationId = new mongoose.Types.ObjectId().toString();
    const user = new mongoose.Types.ObjectId().toString();
    await conversationModel.create({
      conversationId,
      user,
      title: 'Same Title',
      endpoint: EModelEndpoint.openAI,
    });
    mockAddDocuments.mockClear();
    mockGetDocument.mockResolvedValueOnce({ conversationId, title: 'Same Title' });

    await updateTitleAndSync(conversationId, user, 'Same Title');

    expect(mockGetDocument).toHaveBeenCalledWith(conversationId);
    expect(mockAddDocuments).not.toHaveBeenCalled();
    expect(mockUpdateDocuments).not.toHaveBeenCalled();
  });

  test('does NOT index temporary conversations updated via the raw result wrapper', async () => {
    const conversationId = new mongoose.Types.ObjectId().toString();
    const user = new mongoose.Types.ObjectId().toString();
    await conversationModel.collection.insertOne({
      conversationId,
      user,
      title: 'Temporary Conversation',
      endpoint: EModelEndpoint.openAI,
      isTemporary: true,
      expiredAt: new Date(Date.now() + 60 * 60 * 1000),
      _meiliIndex: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await updateTitleAndSync(conversationId, user, 'Renamed Temporary Conversation');

    expect(mockAddDocuments).not.toHaveBeenCalled();
    expect(mockUpdateDocuments).not.toHaveBeenCalled();
  });
});
