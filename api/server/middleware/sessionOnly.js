/**
 * Rejects requests authenticated with a personal access token. Applied after `requireJwtAuth`
 * to account-security routes (2FA management, backup-code regeneration, account deletion, PAT
 * list/delete-by-id) so a leaked PAT cannot be escalated to account takeover. Interactive JWT
 * (and OpenID) sessions pass through unchanged.
 */
const sessionOnly = (req, res, next) => {
  if (req.authStrategy === 'pat') {
    return res.status(403).json({
      message:
        'This action requires an interactive session and cannot be performed with a personal access token.',
    });
  }
  next();
};

module.exports = sessionOnly;
