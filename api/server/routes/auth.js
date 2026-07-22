const express = require('express');
const {
  createSetBalanceConfig,
  forceRefreshCloudFrontAuthCookies,
  createPatHandlers,
} = require('@librechat/api');
const {
  resetPasswordRequestController,
  resetPasswordController,
  registrationController,
  graphTokenController,
  refreshController,
} = require('~/server/controllers/AuthController');
const {
  regenerateBackupCodes,
  disable2FA,
  confirm2FA,
  enable2FA,
  verify2FA,
} = require('~/server/controllers/TwoFactorController');
const { verify2FAWithTempToken } = require('~/server/controllers/auth/TwoFactorAuthController');
const { logoutController } = require('~/server/controllers/auth/LogoutController');
const { loginController } = require('~/server/controllers/auth/LoginController');
const {
  findBalanceByUser,
  upsertBalanceFields,
  createPat,
  listPats,
  deletePat,
} = require('~/models');
const { getAppConfig } = require('~/server/services/Config');
const middleware = require('~/server/middleware');

const setBalanceConfig = createSetBalanceConfig({
  getAppConfig,
  findBalanceByUser,
  upsertBalanceFields,
});

const patHandlers = createPatHandlers({ createPat, listPats, deletePat });

const router = express.Router();
const getCloudFrontAuthCookieRefreshResult = (req, res) => {
  const warmedResult = req.cloudFrontAuthCookieRefreshResult;
  if (warmedResult && (warmedResult.attempted || !warmedResult.enabled)) {
    return warmedResult;
  }

  return forceRefreshCloudFrontAuthCookies(req, res, req.user);
};

const ldapAuth = !!process.env.LDAP_URL && !!process.env.LDAP_USER_SEARCH_BASE;
//Local
router.post('/logout', middleware.requireJwtAuth, logoutController);
router.post(
  '/login',
  middleware.logHeaders,
  middleware.loginLimiter,
  middleware.checkBan,
  middleware.validateEmailLogin,
  ldapAuth ? middleware.requireLdapAuth : middleware.requireLocalAuth,
  setBalanceConfig,
  loginController,
);
router.post('/refresh', refreshController);
router.post('/cloudfront/refresh', middleware.requireJwtAuth, (req, res) => {
  const result = getCloudFrontAuthCookieRefreshResult(req, res);
  if (!result.enabled) {
    return res.sendStatus(404);
  }

  const status = result.refreshed ? 200 : 500;
  return res.status(status).json({
    ok: result.refreshed,
    expiresInSec: result.expiresInSec,
    refreshAfterSec: result.refreshAfterSec,
  });
});
router.post(
  '/register',
  middleware.registerLimiter,
  middleware.checkBan,
  middleware.checkInviteUser,
  middleware.validateRegistration,
  registrationController,
);
router.post(
  '/requestPasswordReset',
  middleware.resetPasswordLimiter,
  middleware.checkBan,
  middleware.validatePasswordReset,
  resetPasswordRequestController,
);
router.post(
  '/resetPassword',
  middleware.resetPasswordSubmissionLimiter,
  middleware.checkBan,
  middleware.validatePasswordReset,
  resetPasswordController,
);

router.post('/2fa/enable', middleware.requireJwtAuth, middleware.sessionOnly, enable2FA);
router.post('/2fa/verify', middleware.requireJwtAuth, middleware.sessionOnly, verify2FA);
router.post(
  '/2fa/verify-temp',
  middleware.setTwoFactorTempUser,
  middleware.twoFactorTempLimiter,
  middleware.checkBan,
  verify2FAWithTempToken,
);
router.post('/2fa/confirm', middleware.requireJwtAuth, middleware.sessionOnly, confirm2FA);
router.post('/2fa/disable', middleware.requireJwtAuth, middleware.sessionOnly, disable2FA);
router.post(
  '/2fa/backup/regenerate',
  middleware.requireJwtAuth,
  middleware.sessionOnly,
  regenerateBackupCodes,
);

router.get('/graph-token', middleware.requireJwtAuth, graphTokenController);

/* Personal access tokens. Register `/pat/current` before `/pat/:id`. */
router.post('/pat', middleware.requireJwtAuth, patHandlers.createPat);
router.get('/pat', middleware.requireJwtAuth, middleware.sessionOnly, patHandlers.listPats);
router.delete('/pat/current', middleware.requireJwtAuth, patHandlers.deleteCurrentPat);
router.delete('/pat/:id', middleware.requireJwtAuth, middleware.sessionOnly, patHandlers.deletePat);

module.exports = router;
