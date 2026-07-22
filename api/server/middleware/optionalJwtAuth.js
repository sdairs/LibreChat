const cookies = require('cookie');
const passport = require('passport');
const { isEnabled, tenantContextMiddleware } = require('@librechat/api');
const { isPatBearer } = require('librechat-data-provider');

const hasPassportStrategy = (strategy) =>
  typeof passport._strategy === 'function' && passport._strategy(strategy) != null;

// This middleware does not require authentication,
// but if the user is authenticated, it will set the user object
// and establish tenant ALS context.
const optionalJwtAuth = (req, res, next) => {
  const usePat = isPatBearer(req.headers.authorization);
  const cookieHeader = req.headers.cookie;
  const tokenProvider = cookieHeader ? cookies.parse(cookieHeader).token_provider : null;
  const useOpenIdJwt =
    !usePat &&
    tokenProvider === 'openid' &&
    isEnabled(process.env.OPENID_REUSE_TOKENS) &&
    hasPassportStrategy('openidJwt');
  const pickStrategy = () => {
    if (usePat) {
      return 'pat';
    }
    return useOpenIdJwt ? 'openidJwt' : 'jwt';
  };
  const strategy = pickStrategy();
  const callback = (err, user) => {
    if (err) {
      return next(err);
    }
    if (user) {
      req.user = user;
      req.authStrategy = strategy;
      return tenantContextMiddleware(req, res, next);
    }
    next();
  };
  passport.authenticate(strategy, { session: false }, callback)(req, res, next);
};

module.exports = optionalJwtAuth;
