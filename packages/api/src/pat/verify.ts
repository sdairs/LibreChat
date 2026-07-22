import { PAT_PREFIX, SystemRoles } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';

const USER_FIELDS_TO_SELECT = '-password -__v -totpSecret -backupCodes';

export interface PatVerifyDependencies {
  validatePat: (token: string) => Promise<{ userId: string; patId: string } | null>;
  getUserById: (userId: string, fieldsToSelect?: string | string[] | null) => Promise<IUser | null>;
  updateUser: (userId: string, updateData: Partial<IUser>) => Promise<IUser | null>;
}

/**
 * Runtime user shape produced by verification: `id` is always set and `idOnTheSource` is coerced to
 * `null` for local users (parity with `jwtStrategy`, whose facade permits the null sentinel).
 */
export type NormalizedPatUser = Omit<IUser, 'idOnTheSource'> & {
  id: string;
  idOnTheSource: string | null;
};

export interface PatVerifyResult {
  user: NormalizedPatUser;
  patId: string;
}

/**
 * Builds the PAT verification function. Reproduces `api/strategies/jwtStrategy.js` user
 * normalization exactly so downstream permission/tenant code sees an identical user shape.
 */
export function createPatVerify(
  deps: PatVerifyDependencies,
): (token: string) => Promise<PatVerifyResult | null> {
  return async (token: string): Promise<PatVerifyResult | null> => {
    if (!token.startsWith(PAT_PREFIX)) {
      return null;
    }

    const validation = await deps.validatePat(token);
    if (!validation) {
      return null;
    }

    const user = await deps.getUserById(validation.userId, USER_FIELDS_TO_SELECT);
    if (!user) {
      return null;
    }

    const normalized = user as NormalizedPatUser;
    normalized.id = String(user._id);
    normalized.idOnTheSource ??= null;
    if (!normalized.role) {
      normalized.role = SystemRoles.USER;
      await deps.updateUser(normalized.id, { role: normalized.role });
    }

    return { user: normalized, patId: validation.patId };
  };
}
