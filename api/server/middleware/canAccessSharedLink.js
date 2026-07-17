const { createSharedLinkAccessMiddleware } = require('@librechat/api');

const canAccessSharedLink = createSharedLinkAccessMiddleware();

module.exports = canAccessSharedLink;
