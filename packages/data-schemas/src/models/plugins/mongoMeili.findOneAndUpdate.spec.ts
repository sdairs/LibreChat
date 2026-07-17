/**
 * Covers the explicit, store-agnostic search-sync helpers exported from
 * `mongoMeili.ts` (the P2(c) rework). They take a plain `SearchSyncDoc` or an id
 * array — never a mongoose model or hydrated document — and upsert into
 * MeiliSearch by primary key (Meili `updateDocuments`; no `_meiliIndex`
 * bookkeeping). Non-syncable (temporary/expired) docs are removed instead.
 *
 * `meiliEnabled` is a module-level constant evaluated when `mongoMeili` is first
 * imported, so the MeiliSearch env vars must be set before the module loads. The
 * module is therefore imported lazily inside `beforeAll`, after the env is set,
 * and the prior values are restored in `afterAll` so this suite does not leak
 * `meiliEnabled: true` into other test files sharing the Jest worker's env.
 */
import type { SearchSyncDoc } from '~/models/plugins/mongoMeili';

const MEILI_ENV_KEYS = ['SEARCH', 'MEILI_HOST', 'MEILI_MASTER_KEY'] as const;
const savedMeiliEnv: Partial<Record<(typeof MEILI_ENV_KEYS)[number], string | undefined>> = {};

const mockAddDocuments = jest.fn();
const mockUpdateDocuments = jest.fn();
const mockDeleteDocument = jest.fn();
const mockDeleteDocuments = jest.fn();
const mockGetDocument = jest.fn();
const mockSearch = jest.fn();
const mockIndex = jest.fn().mockReturnValue({
  getRawInfo: jest.fn(),
  updateSettings: jest.fn(),
  addDocuments: mockAddDocuments,
  addDocumentsInBatches: jest.fn(),
  updateDocuments: mockUpdateDocuments,
  deleteDocument: mockDeleteDocument,
  deleteDocuments: mockDeleteDocuments,
  getDocument: mockGetDocument,
  getDocuments: jest.fn().mockReturnValue({ results: [] }),
  search: mockSearch,
});
jest.mock('meilisearch', () => ({
  MeiliSearch: jest.fn().mockImplementation(() => ({ index: mockIndex })),
}));

const future = () => new Date(Date.now() + 60 * 60 * 1000);
const past = () => new Date(Date.now() - 60 * 60 * 1000);

describe('explicit search-sync helpers', () => {
  let helpers: typeof import('~/models/plugins/mongoMeili');

  beforeAll(async () => {
    for (const key of MEILI_ENV_KEYS) {
      savedMeiliEnv[key] = process.env[key];
    }
    process.env.SEARCH = 'true';
    process.env.MEILI_HOST = 'foo';
    process.env.MEILI_MASTER_KEY = 'bar';
    helpers = await import('~/models/plugins/mongoMeili');
  });

  afterAll(() => {
    for (const key of MEILI_ENV_KEYS) {
      if (savedMeiliEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedMeiliEnv[key];
      }
    }
  });

  beforeEach(() => {
    mockAddDocuments.mockClear();
    mockUpdateDocuments.mockClear();
    mockDeleteDocument.mockClear();
    mockDeleteDocuments.mockClear();
    mockGetDocument.mockReset();
    mockSearch.mockReset();
  });

  describe('syncConversationToSearch', () => {
    const convo = (overrides: Partial<SearchSyncDoc>): SearchSyncDoc => ({
      conversationId: 'c1',
      user: 'u1',
      title: 'Title',
      isTemporary: false,
      expiredAt: null,
      ...overrides,
    });

    test('upserts a retained non-temporary conversation via updateDocuments', async () => {
      await helpers.syncConversationToSearch(convo({ title: 'Fresh' }));

      expect(mockGetDocument).toHaveBeenCalledWith('c1');
      expect(mockUpdateDocuments).toHaveBeenCalledWith(
        [expect.objectContaining({ conversationId: 'c1', title: 'Fresh', user: 'u1' })],
        { primaryKey: 'conversationId' },
      );
    });

    test('re-indexes when the title differs from the MeiliSearch document', async () => {
      mockGetDocument.mockResolvedValueOnce({ conversationId: 'c1', title: 'Old' });

      await helpers.syncConversationToSearch(convo({ title: 'Renamed' }));

      expect(mockUpdateDocuments).toHaveBeenCalledWith(
        [expect.objectContaining({ conversationId: 'c1', title: 'Renamed' })],
        { primaryKey: 'conversationId' },
      );
    });

    test('skips re-indexing when the title already matches', async () => {
      mockGetDocument.mockResolvedValueOnce({ conversationId: 'c1', title: 'Same' });

      await helpers.syncConversationToSearch(convo({ title: 'Same' }));

      expect(mockGetDocument).toHaveBeenCalledWith('c1');
      expect(mockUpdateDocuments).not.toHaveBeenCalled();
      expect(mockDeleteDocument).not.toHaveBeenCalled();
    });

    test('removes a temporary conversation instead of indexing it', async () => {
      await helpers.syncConversationToSearch(convo({ isTemporary: true, expiredAt: future() }));

      expect(mockUpdateDocuments).not.toHaveBeenCalled();
      expect(mockDeleteDocument).toHaveBeenCalledWith('c1');
    });

    test('removes an expired conversation instead of indexing it', async () => {
      await helpers.syncConversationToSearch(convo({ expiredAt: past() }));

      expect(mockUpdateDocuments).not.toHaveBeenCalled();
      expect(mockDeleteDocument).toHaveBeenCalledWith('c1');
    });

    test('skips unfinished conversations entirely', async () => {
      await helpers.syncConversationToSearch(convo({ unfinished: true }));

      expect(mockGetDocument).not.toHaveBeenCalled();
      expect(mockUpdateDocuments).not.toHaveBeenCalled();
      expect(mockDeleteDocument).not.toHaveBeenCalled();
    });

    test('ignores null/undefined docs', async () => {
      await helpers.syncConversationToSearch(null);
      await helpers.syncConversationToSearch(undefined);

      expect(mockUpdateDocuments).not.toHaveBeenCalled();
    });
  });

  describe('syncMessagesToSearch', () => {
    const message = (overrides: Partial<SearchSyncDoc>): SearchSyncDoc => ({
      messageId: 'm1',
      conversationId: 'c1',
      user: 'u1',
      isTemporary: false,
      expiredAt: null,
      ...overrides,
    });

    test('upserts messages via updateDocuments, flattening content into text', async () => {
      await helpers.syncMessagesToSearch([
        message({ content: [{ type: 'text', text: 'hello world' }] }),
      ]);

      expect(mockUpdateDocuments).toHaveBeenCalledTimes(1);
      const [docs, options] = mockUpdateDocuments.mock.calls[0];
      expect(options).toEqual({ primaryKey: 'messageId' });
      expect(docs[0]).toMatchObject({ messageId: 'm1', text: 'hello world' });
      expect(docs[0]).not.toHaveProperty('content');
    });

    test('indexes the plain text body when there is no content array', async () => {
      await helpers.syncMessagesToSearch([message({ text: 'body' })]);

      expect(mockUpdateDocuments).toHaveBeenCalledWith(
        [expect.objectContaining({ messageId: 'm1', text: 'body' })],
        { primaryKey: 'messageId' },
      );
    });

    test('skips unfinished and null messages', async () => {
      await helpers.syncMessagesToSearch([
        message({ messageId: 'm2', unfinished: true }),
        null,
        undefined,
      ]);

      expect(mockUpdateDocuments).not.toHaveBeenCalled();
    });

    test('removes a temporary message instead of indexing it', async () => {
      await helpers.syncMessagesToSearch([message({ isTemporary: true, expiredAt: future() })]);

      expect(mockUpdateDocuments).not.toHaveBeenCalled();
      expect(mockDeleteDocument).toHaveBeenCalledWith('m1');
    });
  });

  describe('removal helpers take explicit id arrays', () => {
    test('removeMessagesFromSearch deletes by messageId', async () => {
      await helpers.removeMessagesFromSearch(['m1', 'm2']);

      expect(mockDeleteDocuments).toHaveBeenCalledWith(['m1', 'm2']);
    });

    test('removeConversationsFromSearch deletes by conversationId', async () => {
      await helpers.removeConversationsFromSearch(['c1']);

      expect(mockDeleteDocuments).toHaveBeenCalledWith(['c1']);
    });

    test('no-op on an empty id array', async () => {
      await helpers.removeMessagesFromSearch([]);
      await helpers.removeConversationsFromSearch([]);

      expect(mockDeleteDocuments).not.toHaveBeenCalled();
    });
  });

  describe('search read helpers return ids only', () => {
    test('searchMessagesIndex returns matching messageIds', async () => {
      mockSearch.mockResolvedValueOnce({ hits: [{ messageId: 'm1' }, { messageId: 'm2' }] });

      const ids = await helpers.searchMessagesIndex('needle', { filter: 'user = "u1"' });

      expect(mockSearch).toHaveBeenCalledWith('needle', { filter: 'user = "u1"' });
      expect(ids).toEqual(['m1', 'm2']);
    });

    test('searchConversationsIndex returns matching conversationIds', async () => {
      mockSearch.mockResolvedValueOnce({ hits: [{ conversationId: 'c1' }] });

      const ids = await helpers.searchConversationsIndex('needle');

      expect(ids).toEqual(['c1']);
    });
  });
});
