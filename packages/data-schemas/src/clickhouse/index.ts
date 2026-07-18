export {
  searchEnabled,
  getClickHouse,
  setClickHouseForTests,
  closeClickHouse,
  pingSearch,
  insertAsync,
} from './client';
export { ensureSearchSchema, searchSchemaDdl } from './ddl';
export { reconcileSearchIndexes } from './reconcile';
export { searchMessagesIndex, searchConversationsIndex, SEARCH_HIT_LIMIT } from './queries';
export {
  syncMessagesToSearch,
  syncConversationToSearch,
  removeMessagesFromSearch,
  purgeConversationsFromSearch,
  onSearchExpired,
} from './sync';
export type { MessageSearchRow, ConvoSearchRow, SearchRemovalKey, SearchSyncDoc } from './rows';
export type { ReconcileSummary, ReconcileTableSummary } from './reconcile';
export type { SearchIndexOptions } from './queries';
