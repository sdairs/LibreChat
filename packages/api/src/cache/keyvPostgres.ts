import { EventEmitter } from 'events';
import { logger, getKv, setKv, deleteKv, clearKv } from '@librechat/data-schemas';

/**
 * PostgreSQL-backed keyv store over the `kv` table, replacing `keyvMongo`. Each Keyv wrapper must
 * own its own instance: Keyv assigns `store.namespace`, which maps to the `kv.namespace` column and
 * scopes {@link KeyvPostgres.clear}, so a shared instance would let one cache overwrite another's
 * namespace on every write.
 *
 * Keyv serializes `{ value, expires }` to a string before calling {@link KeyvPostgres.set} and checks
 * the embedded `expires` on read; the row's `expires_at` mirrors that expiry so the DAL can filter
 * stale rows and the P4 sweeper can purge them. All persistence runs through the tenant-neutral
 * `runAsSystem` kv DAL methods.
 */
export class KeyvPostgres extends EventEmitter {
  public namespace?: string;

  constructor() {
    super();
    this.on('error', (err) => logger.error('KeyvPostgres error:', err));
  }

  private get scope(): string {
    return this.namespace ?? '';
  }

  async get(key: string): Promise<string | undefined> {
    try {
      const value = await getKv<string>(this.scope, key);
      return value ?? undefined;
    } catch (error) {
      this.emit('error', error);
      throw error;
    }
  }

  async set(key: string, value: string, ttl?: number): Promise<void> {
    const expiresAt = typeof ttl === 'number' ? new Date(Date.now() + ttl) : null;
    try {
      await setKv(this.scope, key, value, expiresAt);
    } catch (error) {
      this.emit('error', error);
      throw error;
    }
  }

  async delete(key: string): Promise<boolean> {
    try {
      return await deleteKv(this.scope, key);
    } catch (error) {
      this.emit('error', error);
      throw error;
    }
  }

  async clear(): Promise<void> {
    try {
      await clearKv(this.scope);
    } catch (error) {
      this.emit('error', error);
      throw error;
    }
  }

  /** No-op: the shared Postgres pool outlives any single store instance. */
  async disconnect(): Promise<boolean> {
    return true;
  }
}
