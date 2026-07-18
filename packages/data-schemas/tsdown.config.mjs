import path from 'node:path';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/admin/capabilities.ts',
    'src/testing/index.ts',
    'src/testing/setup.ts',
    'src/testing/teardown.ts',
  ],
  format: ['esm', 'cjs'],
  platform: 'node',
  // TypeScript-based dts (not oxc): the package-root db surface re-exported from `src/index.ts`
  // pulls `src/db/client.ts` — and transitively `src/db/schema/*` — into the entry graph, and oxc's
  // isolatedDeclarations pass cannot emit the drizzle table builders (`export const users =
  // pgTable(...)`, no explicit annotation). tsc-based dts is type-directed and tree-shakes, so the
  // published `index.d.ts` stays free of drizzle inference (the public db signatures are erased to
  // opaque types in `src/db/public.ts`); the `./testing` subpath keeps its full drizzle-typed dts.
  dts: true,
  outDir: 'dist',
  sourcemap: true,
  // Externalize all third-party deps (consumers provide the peers); bundle only `dotenv`
  // so the package stays self-contained for its env-loading side effect, matching the
  // prior Rollup build. `neverBundle` is the 0.22 replacement for the deprecated `external`.
  deps: {
    neverBundle: (id) =>
      id !== 'dotenv' &&
      !id.startsWith('dotenv/') &&
      !id.startsWith('.') &&
      !id.startsWith('~') &&
      !path.isAbsolute(id),
    // dotenv is bundled on purpose, so silence the "detected dependencies in bundle" hint.
    onlyBundle: false,
  },
});
