import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/*.ts',
  out: './drizzle',
  dbCredentials: {
    url: process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL ?? '',
  },
  // `librechat_app` is created and owned outside Drizzle (bootstrap migration); keep drizzle-kit
  // from generating DROP/CREATE ROLE for it while still emitting policies that reference it.
  entities: {
    roles: {
      exclude: ['librechat_app'],
    },
  },
  verbose: true,
  strict: true,
});
