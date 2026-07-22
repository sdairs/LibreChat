const mockResetPassword = jest.fn();
const mockDeleteAllUserSessions = jest.fn();
const mockDeleteAllPats = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

jest.mock('@librechat/api', () => ({
  math: jest.fn(() => 0),
  isEnabled: jest.fn(() => false),
  findOpenIDUser: jest.fn(),
  getOpenIdIssuer: jest.fn(),
  buildOpenIDRefreshParams: jest.fn(),
}));

jest.mock('~/server/services/AuthService', () => ({
  requestPasswordReset: jest.fn(),
  setOpenIDAuthTokens: jest.fn(),
  setCloudFrontAuthCookies: jest.fn(),
  resetPassword: (...args) => mockResetPassword(...args),
  setAuthTokens: jest.fn(),
  registerUser: jest.fn(),
}));

jest.mock('~/models', () => ({
  deleteAllUserSessions: (...args) => mockDeleteAllUserSessions(...args),
  deleteAllPats: (...args) => mockDeleteAllPats(...args),
  getUserById: jest.fn(),
  findSession: jest.fn(),
  updateUser: jest.fn(),
  findUser: jest.fn(),
}));

jest.mock('~/server/services/GraphTokenService', () => ({ getGraphApiToken: jest.fn() }));
jest.mock('~/strategies', () => ({ getOpenIdConfig: jest.fn(), getOpenIdEmail: jest.fn() }));

const { resetPasswordController } = require('../AuthController');

const mockRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

describe('resetPasswordController — personal access token revocation', () => {
  const userId = '019f897d-b5c0-735e-b114-fd0a8ce5a030';

  beforeEach(() => {
    jest.clearAllMocks();
    mockDeleteAllUserSessions.mockResolvedValue(undefined);
    mockDeleteAllPats.mockResolvedValue(0);
  });

  it('revokes the user PATs alongside sessions after a successful reset', async () => {
    mockResetPassword.mockResolvedValue({ message: 'Password reset was successful' });
    const req = { body: { userId, token: 'reset-token', password: 'NewPassword123!' } };
    const res = mockRes();

    await resetPasswordController(req, res);

    expect(mockDeleteAllUserSessions).toHaveBeenCalledWith({ userId });
    expect(mockDeleteAllPats).toHaveBeenCalledWith(userId);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('does not revoke PATs when the reset fails', async () => {
    mockResetPassword.mockResolvedValue(new Error('Invalid or expired password reset token'));
    const req = { body: { userId, token: 'bad-token', password: 'NewPassword123!' } };
    const res = mockRes();

    await resetPasswordController(req, res);

    expect(mockDeleteAllPats).not.toHaveBeenCalled();
    expect(mockDeleteAllUserSessions).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });
});
