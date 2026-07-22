import { PAT_PREFIX, extractBearerToken, isPatBearer } from './pat';

describe('PAT bearer helpers', () => {
  const patToken = `${PAT_PREFIX}${'0'.repeat(64)}`;

  describe('extractBearerToken', () => {
    it('extracts the token from a standard Bearer header', () => {
      expect(extractBearerToken(`Bearer ${patToken}`)).toBe(patToken);
    });

    it('matches the scheme case-insensitively (RFC 7235)', () => {
      expect(extractBearerToken(`bearer ${patToken}`)).toBe(patToken);
      expect(extractBearerToken(`BEARER ${patToken}`)).toBe(patToken);
      expect(extractBearerToken(`BeArEr ${patToken}`)).toBe(patToken);
    });

    it('returns null for missing, malformed, or non-Bearer headers', () => {
      expect(extractBearerToken(undefined)).toBeNull();
      expect(extractBearerToken('')).toBeNull();
      expect(extractBearerToken(patToken)).toBeNull();
      expect(extractBearerToken(`Basic ${patToken}`)).toBeNull();
    });
  });

  describe('isPatBearer', () => {
    it('is true for a lowercase bearer scheme carrying an lcp_ token', () => {
      expect(isPatBearer(`bearer ${patToken}`)).toBe(true);
      expect(isPatBearer(`Bearer ${patToken}`)).toBe(true);
    });

    it('is false for a JWT bearer or a non-lcp token', () => {
      expect(isPatBearer('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def')).toBe(false);
      expect(isPatBearer('Bearer sk-0123456789')).toBe(false);
      expect(isPatBearer(undefined)).toBe(false);
    });
  });
});
