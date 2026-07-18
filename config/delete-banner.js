const path = require('path');
const { sql } = require('drizzle-orm');
const { getDb, closeDb } = require('@librechat/data-schemas');
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { askQuestion, silentExit } = require('./helpers');
const connect = require('./connect');

(async () => {
  await connect();

  console.purple('--------------------------');
  console.purple('Delete the banner!');
  console.purple('--------------------------');

  const now = new Date();

  try {
    const banners = await getDb().execute(
      sql`SELECT id, message, display_from, display_to, is_public
          FROM banners
          WHERE display_from <= ${now} AND (display_to >= ${now} OR display_to IS NULL)
          LIMIT 1`,
    );
    const banner = banners.rows[0];

    if (!banner) {
      console.yellow('No banner found to delete.');
      await closeDb();
      silentExit(0);
    }

    console.purple('Current banner:');
    console.log(`Message: ${banner.message}`);
    console.log(`Display From: ${banner.display_from}`);
    console.log(`Display To: ${banner.display_to || 'Not specified'}`);
    console.log(`Is Public: ${banner.is_public}`);

    const confirmDelete = await askQuestion('Do you want to delete this banner? (y/N): ');

    if (confirmDelete.toLowerCase() === 'y') {
      await getDb().execute(sql`DELETE FROM banners WHERE id = ${banner.id}`);
      console.green('Banner deleted successfully!');
    } else {
      console.yellow('Banner deletion cancelled.');
    }
  } catch (error) {
    console.red('Error: ' + error.message);
    console.error(error);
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
