// Jest globalSetup shim: boots the shared embedded-postgres cluster + migrated template DB used by
// PG-backed DAL specs (p2-schema §7). Runs once per packages/api suite; Mongo suites are unaffected.
module.exports = require('@librechat/data-schemas/testing/setup');
