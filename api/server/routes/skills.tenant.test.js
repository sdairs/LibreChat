process.env.TENANT_ISOLATION_STRICT = 'true';

const express = require('express');
const request = require('supertest');
const JSZip = require('jszip');
const { v7: uuidv7 } = require('uuid');
const { setDbForTests, tenantStorage } = require('@librechat/data-schemas');
const { createTestDb, seedUser, truncateAllTables } = require('@librechat/data-schemas/testing');
const { SystemRoles, ResourceType, AccessRoleIds, PrincipalType } = require('librechat-data-provider');

const TEST_TENANT = 'tenant-skills-strict';
const OTHER_TENANT = 'tenant-skills-other';

jest.mock('~/server/services/Config', () => ({
  getCachedTools: jest.fn().mockResolvedValue({}),
  getAppConfig: jest.fn().mockResolvedValue({
    fileStrategy: 'local',
    paths: { uploads: '/tmp/uploads', images: '/tmp/images' },
  }),
}));

jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = {
    fileStrategy: 'local',
    paths: { uploads: '/tmp/uploads', images: '/tmp/images' },
  };
  next();
});

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn().mockReturnValue({
    saveBuffer: jest.fn().mockResolvedValue('/uploads/test/file.txt'),
    getDownloadStream: jest.fn().mockResolvedValue({
      pipe: jest.fn(),
      on: jest.fn(),
      [Symbol.asyncIterator]: async function* () {
        yield Buffer.from('test content');
      },
    }),
  }),
}));

jest.mock('~/server/utils/getFileStrategy', () => ({
  getFileStrategy: jest.fn().mockReturnValue('local'),
}));

// Keep every DAL method real (PG-backed, RLS-enforced); only `getRoleByName` is a permissive jest fn.
jest.mock('~/models', () => {
  const actual = jest.requireActual('~/models');
  return {
    ...actual,
    getRoleByName: jest.fn(),
  };
});

jest.mock('~/server/middleware', () => {
  const actual = jest.requireActual('~/server/middleware');
  const { tenantStorage } = require('@librechat/data-schemas');

  return {
    requireJwtAuth: (req, _res, next) => {
      const tenantId = req.tenantId ?? req.user?.tenantId;
      if (!tenantId) {
        next();
        return;
      }
      tenantStorage.run({ tenantId }, async () => next());
    },
    canAccessSkillResource: actual.canAccessSkillResource,
  };
});

const db = require('~/models');

let app;
let t;
let testUsers;
let ownerRoleId;
let currentTestUser;
let currentRequestTenantId;

function setTestUser(user) {
  currentTestUser = user;
}

function toRequestUser(user) {
  return {
    ...user,
    id: user._id.toString(),
    _id: user._id,
    name: user.name,
    role: user.role,
    tenantId: user.tenantId,
  };
}

/** Runs a callback inside the given tenant's AsyncLocalStorage context (drives RLS + insert tenant). */
async function runInTenant(tenantId, fn) {
  return tenantStorage.run({ tenantId }, fn);
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (currentRequestTenantId) {
      req.tenantId = currentRequestTenantId;
    }
    if (currentTestUser) {
      req.user = toRequestUser(currentTestUser);
    }
    next();
  });

  app.use('/api/skills', require('./skills'));
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  // Roles and users are seeded inside the tenant context so their `tenant_id` matches TEST_TENANT
  // (the RLS policy is strict equality — platform-scoped `''` rows are invisible under a tenant).
  await runInTenant(TEST_TENANT, setupTestData);
  currentTestUser = testUsers.owner;
  currentRequestTenantId = undefined;
});

afterEach(() => {
  currentTestUser = testUsers.owner;
  currentRequestTenantId = undefined;
});

async function setupTestData() {
  await db.seedDefaultRoles();
  ownerRoleId = (await db.findRoleByIdentifier(AccessRoleIds.SKILL_OWNER))._id;

  testUsers = {
    owner: {
      _id: await seedUser(t.db, { name: 'Strict Skill Owner', email: 'strict-skill-owner@test.com' }),
      name: 'Strict Skill Owner',
      role: SystemRoles.USER,
      tenantId: TEST_TENANT,
    },
  };

  db.getRoleByName.mockImplementation((roleName) => {
    if (roleName === SystemRoles.USER || roleName === SystemRoles.ADMIN) {
      return {
        permissions: {
          SKILLS: {
            USE: true,
            CREATE: true,
            SHARE: true,
            SHARE_PUBLIC: true,
          },
        },
      };
    }
    return null;
  });
}

async function createSkillAsOwner(overrides = {}) {
  return request(app)
    .post('/api/skills')
    .send({
      name: 'strict-file-skill',
      description: 'A strict tenant skill used in multipart route tests.',
      body: '# Strict File Skill',
      ...overrides,
    });
}

describe('Skill multipart routes under strict tenant isolation', () => {
  it('imports a skill zip and writes skill, ACL, and files in the request tenant', async () => {
    const zip = new JSZip();
    zip.file(
      'SKILL.md',
      [
        '---',
        'name: strict-import',
        'description: Strict tenant import route test skill.',
        '---',
        '# Strict Import',
      ].join('\n'),
    );
    zip.file('scripts/run.sh', 'echo strict');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const res = await request(app).post('/api/skills/import').attach('file', buffer, {
      filename: 'strict-import.skill',
      contentType: 'application/zip',
    });

    expect(res.status).toBe(201);
    expect(res.body.tenantId).toBe(TEST_TENANT);
    expect(res.body._importSummary.filesSucceeded).toBe(1);

    const skillId = res.body._id;
    const { skill, acl, file } = await runInTenant(TEST_TENANT, async () => {
      const skill = await db.getSkillById(skillId);
      const acl = (await db.findEntriesByResource(ResourceType.SKILL, skillId)).find(
        (e) =>
          e.principalType === PrincipalType.USER &&
          String(e.principalId) === testUsers.owner._id,
      );
      const file = await db.getSkillFileByPath(skillId, 'scripts/run.sh');
      return { skill, acl, file };
    });

    expect(skill.tenantId).toBe(TEST_TENANT);
    expect(acl).toEqual(
      expect.objectContaining({
        tenantId: TEST_TENANT,
        roleId: ownerRoleId,
      }),
    );
    expect(file).toEqual(
      expect.objectContaining({
        tenantId: TEST_TENANT,
        relativePath: 'scripts/run.sh',
      }),
    );

    // RLS isolation: the row is invisible from a different tenant's context.
    const crossTenant = await runInTenant(OTHER_TENANT, () => db.getSkillById(skillId));
    expect(crossTenant).toBeNull();
  });

  it('imports using the resolved request tenant when user tenant differs', async () => {
    currentRequestTenantId = TEST_TENANT;
    setTestUser({
      ...testUsers.owner,
      tenantId: 'stale-user-tenant',
    });

    const res = await request(app)
      .post('/api/skills/import')
      .attach('file', Buffer.from('# Request Tenant Markdown'), {
        filename: 'request-tenant.md',
        contentType: 'text/markdown',
      });

    expect(res.status).toBe(201);
    expect(res.body.tenantId).toBe(TEST_TENANT);

    const savedSkill = await runInTenant(TEST_TENANT, () => db.getSkillById(res.body._id));
    expect(savedSkill).toEqual(
      expect.objectContaining({
        tenantId: TEST_TENANT,
      }),
    );
  });

  it('rejects multipart import in strict mode when the request has no tenant', async () => {
    setTestUser({
      _id: uuidv7(),
      name: 'No Tenant',
      role: SystemRoles.USER,
    });

    const res = await request(app)
      .post('/api/skills/import')
      .attach('file', Buffer.from('# No Tenant'), {
        filename: 'no-tenant.md',
        contentType: 'text/markdown',
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Tenant context required/);
  });

  it('uploads an individual skill file in the request tenant', async () => {
    const created = await createSkillAsOwner();
    expect(created.status).toBe(201);

    const res = await request(app)
      .post(`/api/skills/${created.body._id}/files`)
      .field('relativePath', 'scripts/manual.sh')
      .attach('file', Buffer.from('echo manual'), {
        filename: 'manual.sh',
        contentType: 'text/x-shellscript',
      });

    expect(res.status).toBe(200);
    expect(res.body.tenantId).toBe(TEST_TENANT);

    const savedFile = await runInTenant(TEST_TENANT, () =>
      db.getSkillFileByPath(created.body._id, 'scripts/manual.sh'),
    );
    expect(savedFile).toEqual(
      expect.objectContaining({
        tenantId: TEST_TENANT,
        relativePath: 'scripts/manual.sh',
      }),
    );
  });

  it('uploads an individual skill file using the resolved request tenant', async () => {
    const created = await createSkillAsOwner({ name: 'request-tenant-file-skill' });
    expect(created.status).toBe(201);

    currentRequestTenantId = TEST_TENANT;
    setTestUser({
      ...testUsers.owner,
      tenantId: 'stale-user-tenant',
    });

    const res = await request(app)
      .post(`/api/skills/${created.body._id}/files`)
      .field('relativePath', 'scripts/request-tenant.sh')
      .attach('file', Buffer.from('echo request tenant'), {
        filename: 'request-tenant.sh',
        contentType: 'text/x-shellscript',
      });

    expect(res.status).toBe(200);
    expect(res.body.tenantId).toBe(TEST_TENANT);

    const savedFile = await runInTenant(TEST_TENANT, () =>
      db.getSkillFileByPath(created.body._id, 'scripts/request-tenant.sh'),
    );
    expect(savedFile).toEqual(
      expect.objectContaining({
        tenantId: TEST_TENANT,
        relativePath: 'scripts/request-tenant.sh',
      }),
    );
  });
});
