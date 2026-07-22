const passport = require('passport');
const { logger } = require('@librechat/data-schemas');
const { createPatVerify } = require('@librechat/api');
const { validatePat, getUserById, updateUser } = require('~/models');

const BEARER_PREFIX = 'Bearer ';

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
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith(BEARER_PREFIX)) {
      return this.fail(401);
    }
    const token = authHeader.slice(BEARER_PREFIX.length);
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
