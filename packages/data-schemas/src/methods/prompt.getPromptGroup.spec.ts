import mongoose from 'mongoose';
import { eq } from 'drizzle-orm';

import type { TestDb } from '~/testing';

import { SYSTEM_TENANT_ID, tenantStorage } from '~/config/tenantContext';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { promptGroups, prompts } from '~/db/schema';
import { createMethods } from './index';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  silent: true,
}));

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

let t: TestDb;
let methods: ReturnType<typeof createMethods>;

/** Runs `fn` in a tenant context (or none when `tenantId` is falsy) so the wrapper sets `app.tenant_id`. */
function withTenant<T>(tenantId: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (!tenantId) {
    return fn();
  }
  return tenantStorage.run({ tenantId }, fn);
}

/**
 * Seeds a prompt group and its production prompt. The group (and author) live in `tenantId`; the
 * production prompt lives in `promptTenantId ?? tenantId` — the cross-tenant case exercises RLS.
 */
async function seedGroupAndPrompt(
  opts: { tenantId?: string; promptTenantId?: string } = {},
): Promise<{ groupId: string; promptId: string }> {
  const groupTenant = opts.tenantId;
  const promptTenant = opts.promptTenantId ?? opts.tenantId;

  const author = await withTenant(groupTenant, () => seedUser(t.db));

  const groupId = await withTenant(groupTenant, async () => {
    const [row] = await t.db
      .insert(promptGroups)
      .values({
        id: newId(),
        name: 'Repro Group',
        category: '',
        author,
        authorName: 'Test Author',
        productionId: null,
        tenantId: getInsertTenantId(),
      })
      .returning({ id: promptGroups.id });
    return row.id;
  });

  const promptId = await withTenant(promptTenant, async () => {
    const [row] = await t.db
      .insert(prompts)
      .values({
        id: newId(),
        groupId,
        author,
        prompt: 'Hello {{name}}',
        type: 'text',
        tenantId: getInsertTenantId(),
      })
      .returning({ id: prompts.id });
    return row.id;
  });

  await withTenant(groupTenant, async () => {
    await t.db
      .update(promptGroups)
      .set({ productionId: promptId })
      .where(eq(promptGroups.id, groupId));
  });

  return { groupId, promptId };
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('getPromptGroup', () => {
  it('returns the group with productionPrompt populated when no tenant context is set', async () => {
    const { groupId } = await seedGroupAndPrompt();
    const result = await methods.getPromptGroup({ _id: groupId });

    expect(result).not.toBeNull();
    expect(result?.productionPrompt).toBeTruthy();
    expect((result?.productionPrompt as { prompt: string }).prompt).toBe('Hello {{name}}');
  });

  it('returns the group with productionPrompt populated when tenant matches', async () => {
    const { groupId } = await seedGroupAndPrompt({ tenantId: TENANT_A });

    const result = await withTenant(TENANT_A, () => methods.getPromptGroup({ _id: groupId }));

    expect(result).not.toBeNull();
    expect(result?.productionPrompt).toBeTruthy();
    expect((result?.productionPrompt as { prompt: string }).prompt).toBe('Hello {{name}}');
  });

  it('clears productionPrompt when the joined prompt belongs to a different tenant (RLS)', async () => {
    const { groupId } = await seedGroupAndPrompt({ tenantId: TENANT_A, promptTenantId: TENANT_B });

    const result = await withTenant(TENANT_A, () => methods.getPromptGroup({ _id: groupId }));

    expect(result).not.toBeNull();
    expect(result?.productionPrompt).toBeNull();
  });

  it('returns the group with productionPrompt populated under SYSTEM_TENANT_ID context', async () => {
    const { groupId } = await seedGroupAndPrompt({ tenantId: TENANT_A, promptTenantId: TENANT_B });

    const result = await withTenant(SYSTEM_TENANT_ID, () =>
      methods.getPromptGroup({ _id: groupId }),
    );

    expect(result).not.toBeNull();
    expect(result?.productionPrompt).toBeTruthy();
    expect((result?.productionPrompt as { prompt: string }).prompt).toBe('Hello {{name}}');
  });

  it('returns null when the group does not exist', async () => {
    const result = await methods.getPromptGroup({ _id: newId() });
    expect(result).toBeNull();
  });

  it('returns null for a non-uuid _id', async () => {
    const result = await methods.getPromptGroup({ _id: 'not-a-uuid' });
    expect(result).toBeNull();
  });

  it('accepts string _id values (route-handler shape)', async () => {
    const { groupId } = await seedGroupAndPrompt();
    const result = await methods.getPromptGroup({ _id: groupId });
    expect(result).not.toBeNull();
    expect((result?.productionPrompt as { prompt: string }).prompt).toBe('Hello {{name}}');
  });
});
