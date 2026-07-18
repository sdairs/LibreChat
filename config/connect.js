const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
const { pingDb } = require('@librechat/data-schemas');
require('./helpers');

/**
 * Assert `DATABASE_URL` is configured and warm the Postgres pool with a `SELECT 1`.
 * Fails fast (same contract the Mongo boot had) so CLI scripts never run half-connected.
 */
async function connect() {
  if (!process.env.DATABASE_URL) {
    console.red('Error: DATABASE_URL is not set. Configure it in your .env file.');
    process.exit(1);
  }

  try {
    console.orange('Warming up the engines...');
    await pingDb();
  } catch (e) {
    console.error(e);
    process.exit(1);
  }
}

module.exports = connect;
