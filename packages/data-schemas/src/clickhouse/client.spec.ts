import type { ClickHouseClient } from '@clickhouse/client';
import type { MessageSearchRow } from './rows';
import {
  insertAsync,
  pingSearch,
  getClickHouse,
  searchEnabled,
  closeClickHouse,
  setClickHouseForTests,
} from './client';

const ORIGINAL_ENV = { ...process.env };

interface StubOverrides {
  insert?: jest.Mock;
  ping?: jest.Mock;
  close?: jest.Mock;
}

interface Stub {
  client: ClickHouseClient;
  insert: jest.Mock;
  ping: jest.Mock;
  close: jest.Mock;
}

/** Minimal ClickHouse client double — only the three methods these helpers call. */
function makeClient(overrides: StubOverrides = {}): Stub {
  const insert = overrides.insert ?? jest.fn().mockResolvedValue({ executed: true, query_id: 'q' });
  const ping = overrides.ping ?? jest.fn().mockResolvedValue({ success: true });
  const close = overrides.close ?? jest.fn().mockResolvedValue(undefined);
  const client = { insert, ping, close } as unknown as ClickHouseClient;
  return { client, insert, ping, close };
}

const ROW: MessageSearchRow = {
  message_id: '00000000-0000-0000-0000-000000000001',
  conversation_id: '00000000-0000-0000-0000-000000000002',
  user_id: '00000000-0000-0000-0000-000000000003',
  tenant_id: '',
  sender: 'User',
  text: 'hello world',
  updated_at: '2026-07-17T00:00:00.000Z',
  is_deleted: 0,
};

function enableEnv(): void {
  process.env.SEARCH = 'true';
  process.env.CLICKHOUSE_URL = 'http://localhost:8123';
}

function disableEnv(): void {
  delete process.env.SEARCH;
  delete process.env.CLICKHOUSE_URL;
}

beforeEach(() => {
  setClickHouseForTests(undefined);
});

afterEach(() => {
  setClickHouseForTests(undefined);
  process.env = { ...ORIGINAL_ENV };
});

describe('searchEnabled', () => {
  it('is false when SEARCH is unset', () => {
    disableEnv();
    process.env.CLICKHOUSE_URL = 'http://localhost:8123';
    expect(searchEnabled()).toBe(false);
  });

  it('is false when SEARCH is true but CLICKHOUSE_URL is absent', () => {
    disableEnv();
    process.env.SEARCH = 'true';
    expect(searchEnabled()).toBe(false);
  });

  it('is true when SEARCH is true and CLICKHOUSE_URL is set', () => {
    enableEnv();
    expect(searchEnabled()).toBe(true);
  });

  it('treats SEARCH case-insensitively and trims whitespace', () => {
    disableEnv();
    process.env.SEARCH = '  TRUE ';
    process.env.CLICKHOUSE_URL = 'http://localhost:8123';
    expect(searchEnabled()).toBe(true);
  });
});

describe('disabled gate', () => {
  beforeEach(() => {
    disableEnv();
  });

  it('getClickHouse returns null and caches it', () => {
    expect(getClickHouse()).toBeNull();
    expect(getClickHouse()).toBeNull();
  });

  it('pingSearch resolves false with no client', async () => {
    await expect(pingSearch()).resolves.toBe(false);
  });

  it('insertAsync no-ops without a client', async () => {
    await expect(insertAsync('messages_search', [ROW])).resolves.toBeUndefined();
  });
});

describe('insertAsync', () => {
  it('sends async_insert with wait_for_async_insert 0 by default', async () => {
    const stub = makeClient();
    setClickHouseForTests(stub.client);
    await insertAsync('messages_search', [ROW]);
    expect(stub.insert).toHaveBeenCalledTimes(1);
    expect(stub.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        table: 'messages_search',
        values: [ROW],
        format: 'JSONEachRow',
        clickhouse_settings: { async_insert: 1, wait_for_async_insert: 0 },
      }),
    );
  });

  it('sends wait_for_async_insert 1 when requested', async () => {
    const stub = makeClient();
    setClickHouseForTests(stub.client);
    await insertAsync('convos_search', [ROW], 1);
    expect(stub.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        clickhouse_settings: { async_insert: 1, wait_for_async_insert: 1 },
      }),
    );
  });

  it('does not call insert for an empty batch', async () => {
    const stub = makeClient();
    setClickHouseForTests(stub.client);
    await insertAsync('messages_search', []);
    expect(stub.insert).not.toHaveBeenCalled();
  });

  it('never throws when the client insert rejects', async () => {
    const insert = jest.fn().mockRejectedValue(new Error('CH down'));
    const stub = makeClient({ insert });
    setClickHouseForTests(stub.client);
    await expect(insertAsync('messages_search', [ROW])).resolves.toBeUndefined();
    expect(insert).toHaveBeenCalledTimes(1);
  });
});

describe('pingSearch', () => {
  it('returns true when the client reports success', async () => {
    const stub = makeClient({ ping: jest.fn().mockResolvedValue({ success: true }) });
    setClickHouseForTests(stub.client);
    await expect(pingSearch()).resolves.toBe(true);
  });

  it('returns false on a dead server (ping success false)', async () => {
    const stub = makeClient({
      ping: jest.fn().mockResolvedValue({ success: false, error: new Error('unreachable') }),
    });
    setClickHouseForTests(stub.client);
    await expect(pingSearch()).resolves.toBe(false);
  });
});

describe('closeClickHouse', () => {
  it('closes the injected client and resets the singleton', async () => {
    const stub = makeClient();
    setClickHouseForTests(stub.client);
    await closeClickHouse();
    expect(stub.close).toHaveBeenCalledTimes(1);
    disableEnv();
    expect(getClickHouse()).toBeNull();
  });

  it('resolves when there is no client', async () => {
    await expect(closeClickHouse()).resolves.toBeUndefined();
  });
});
