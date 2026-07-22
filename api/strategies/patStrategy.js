const passport = require('passport');
const { logger } = require('@librechat/data-schemas');
const { createPatVerify } = require('@librechat/api');
const { extractBearerToken } = require('librechat-data-provider');
const { validatePat, getUserById, updateUser } = require('~/models');

/**
 * Passport strategy for personal access tokens (`lcp_` bearer). Reproduces jwtStrategy's user
 * normalization via `createPatVerify` and sets `req.patId` so revoke-current can identify the
 * calling token.
 */
class PatStrategy extends passport.Strategy {
  constructor(verify) {
    super();
    this.name = 'pat';
    this.verify = verify;
  }

  authenticate(req) {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      return this.fail(401);
    }
    this.verify(token)
      .then((result) => {
        if (!result) {
          return this.fail(401);
        }
        req.patId = result.patId;
        this.success(result.user);
      })
      .catch((err) => {
        logger.error('[patStrategy] Error verifying personal access token:', err);
        this.error(err);
      });
  }
}

const patLogin = () => new PatStrategy(createPatVerify({ validatePat, getUserById, updateUser }));

module.exports = patLogin;
