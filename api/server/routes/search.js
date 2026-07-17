const express = require('express');
const { isEnabled } = require('@librechat/api');
const { pingSearch } = require('@librechat/data-schemas');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');

const router = express.Router();

router.use(requireJwtAuth);

router.get('/enable', async function (req, res) {
  if (!isEnabled(process.env.SEARCH)) {
    return res.send(false);
  }
  return res.send(await pingSearch());
});

module.exports = router;
