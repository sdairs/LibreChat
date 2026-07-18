const path = require('path');
const { sql } = require('drizzle-orm');
const { getDb, closeDb } = require('@librechat/data-schemas');
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { askQuestion, silentExit } = require('./helpers');
const connect = require('./connect');

(async () => {
  await connect();

  console.purple('--------------------------');
  console.purple('Reset terms acceptance');
  console.purple('--------------------------');

  console.yellow('This will reset the terms acceptance for all users.');
  const confirm = await askQuestion('Are you sure you want to proceed? (y/n): ');

  if (confirm.toLowerCase() !== 'y') {
    console.yellow('Operation cancelled.');
    await closeDb();
    silentExit(0);
  }

  try {
    const result = await getDb().execute(
      sql`UPDATE users SET terms_accepted = false, terms_accepted_at = NULL, updated_at = now()`,
    );
    console.green(`Updated ${result.rowCount ?? 0} user(s).`);
  } catch (error) {
    console.red('Error resetting terms acceptance:', error);
    await closeDb();
    silentExit(1);
  }

  await closeDb();
  silentExit(0);
})();

process.on('uncaughtException', (err) => {
  if (!err.message.includes('fetch failed')) {
    console.error('There was an uncaught error:');
    console.error(err);
  }

  if (err.message.includes('fetch failed')) {
    return;
  } else {
    process.exit(1);
  }
});
