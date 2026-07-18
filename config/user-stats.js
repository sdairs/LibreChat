const path = require('path');
const { sql } = require('drizzle-orm');
const { getDb, closeDb } = require('@librechat/data-schemas');
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { silentExit } = require('./helpers');
const { findUsers } = require('~/models');
const connect = require('./connect');

async function countConversations(userId) {
  const result = await getDb().execute(
    sql`SELECT count(*)::int AS value FROM conversations WHERE user_id = ${userId}`,
  );
  return result.rows[0]?.value ?? 0;
}

async function countMessages(userId) {
  const result = await getDb().execute(
    sql`SELECT count(*)::int AS value FROM messages WHERE user_id = ${userId}`,
  );
  return result.rows[0]?.value ?? 0;
}

(async () => {
  await connect();

  /**
   * Show the welcome / help menu
   */
  console.purple('-----------------------------');
  console.purple('Show the stats of all users');
  console.purple('-----------------------------');

  const users = await findUsers({});
  const userData = [];
  for (const user of users) {
    const conversationsCount = await countConversations(user._id);
    const messagesCount = await countMessages(user._id);

    userData.push({
      User: user.name,
      Email: user.email,
      Conversations: conversationsCount,
      Messages: messagesCount,
    });
  }

  userData.sort((a, b) => {
    if (a.Conversations !== b.Conversations) {
      return b.Conversations - a.Conversations;
    }

    return b.Messages - a.Messages;
  });

  console.table(userData);

  await closeDb();
  silentExit(0);
})();

process.on('uncaughtException', (err) => {
  if (!err.message.includes('fetch failed')) {
    console.error('There was an uncaught error:');
    console.error(err);
  }

  if (!err.message.includes('fetch failed')) {
    process.exit(1);
  }
});
