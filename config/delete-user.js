#!/usr/bin/env node
const path = require('path');
const { closeDb } = require('@librechat/data-schemas');
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { askQuestion, silentExit } = require('./helpers');
const { findUser, deleteUserById } = require('~/models');
const connect = require('./connect');

async function gracefulExit(code = 0) {
  await closeDb();
  silentExit(code);
}

(async () => {
  await connect();

  console.purple('---------------');
  console.purple('Deleting a user and all related data');
  console.purple('---------------');

  // 1) Get email
  let email = process.argv[2]?.trim();
  if (!email) {
    email = (await askQuestion('Email:')).trim();
  }

  // 2) Find user
  const user = await findUser({ email: email.toLowerCase() });
  if (!user) {
    console.yellow(`No user found with email "${email}"`);
    return gracefulExit(0);
  }

  // 3) Confirm full deletion. All related rows (conversations, messages, balances,
  //    transactions, sessions, ...) are removed by Postgres foreign-key cascades.
  const confirmAll = await askQuestion(
    `Really delete user ${user.email} (${user._id}) and ALL their data? (y/N)`,
  );
  if (confirmAll.toLowerCase() !== 'y') {
    console.yellow('Aborted.');
    return gracefulExit(0);
  }

  const result = await deleteUserById(user._id);
  if (result.deletedCount === 0) {
    console.red(result.message);
    return gracefulExit(1);
  }

  console.green(`✔ Successfully deleted user ${email} and all associated data.`);

  return gracefulExit(0);
})().catch(async (err) => {
  if (!err.message.includes('fetch failed')) {
    console.error('There was an uncaught error:');
    console.error(err);
    await closeDb();
    process.exit(1);
  }
});
