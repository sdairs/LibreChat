let mockVerify;
jest.mock('@librechat/api', () => ({
  createPatVerify: jest.fn(
    () =>
      (...args) =>
        mockVerify(...args),
  ),
}));

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));

jest.mock('~/models', () => ({
  validatePat: jest.fn(),
  getUserById: jest.fn(),
  updateUser: jest.fn(),
}));

const patLogin = require('./patStrategy');

const runStrategy = (strategy, req) =>
  new Promise((resolve) => {
    strategy.success = (user, info) => resolve({ type: 'success', user, info });
    strategy.fail = (challenge, status) => resolve({ type: 'fail', challenge, status });
    strategy.error = (err) => resolve({ type: 'error', err });
    strategy.authenticate(req);
  });

describe('patStrategy', () => {
  beforeEach(() => {
    mockVerify = jest.fn();
  });

  it('fails 401 when the Authorization header is missing', async () => {
    const result = await runStrategy(patLogin(), { headers: {} });
    expect(result.type).toBe('fail');
    expect(result.challenge).toBe(401);
  });

  it('fails 401 when the header is not a Bearer token', async () => {
    const result = await runStrategy(patLogin(), { headers: { authorization: 'lcp_abc' } });
    expect(result.type).toBe('fail');
  });

  it('fails 401 when verification returns null', async () => {
    mockVerify.mockResolvedValue(null);
    const result = await runStrategy(patLogin(), {
      headers: { authorization: 'Bearer lcp_bad' },
    });
    expect(result.type).toBe('fail');
    expect(result.challenge).toBe(401);
  });

  it('succeeds, passes the user through, and sets req.patId', async () => {
    const user = { id: 'user-1', _id: 'user-1' };
    mockVerify.mockResolvedValue({ user, patId: 'pat-1' });
    const req = { headers: { authorization: 'Bearer lcp_good' } };

    const result = await runStrategy(patLogin(), req);

    expect(result.type).toBe('success');
    expect(result.user).toBe(user);
    expect(mockVerify).toHaveBeenCalledWith('lcp_good');
    expect(req.patId).toBe('pat-1');
  });

  it('calls error when verification throws', async () => {
    mockVerify.mockRejectedValue(new Error('boom'));
    const result = await runStrategy(patLogin(), {
      headers: { authorization: 'Bearer lcp_x' },
    });
    expect(result.type).toBe('error');
    expect(result.err.message).toBe('boom');
  });
});
