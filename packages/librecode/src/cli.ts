#!/usr/bin/env node
const message = [
  'librecode: the interactive terminal client is not built yet.',
  'M0 ships a headless proof only — run it with:',
  '  LIBRECODE_EMAIL=... LIBRECODE_PASSWORD=... npm run smoke -w librecode',
  'The TUI arrives in M2 (see plans/librecode.md).',
].join('\n');

process.stdout.write(`${message}\n`);
