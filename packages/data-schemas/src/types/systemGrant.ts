import type { PrincipalType } from 'librechat-data-provider';
import type { SystemCapability } from '~/types/admin';

export type SystemGrant = {
  /** The type of principal — matches PrincipalType enum values */
  principalType: PrincipalType;
  /** uuid string for user/group, role name string for role */
  principalId: string;
  /** The capability being granted */
  capability: SystemCapability;
  /** Absent = platform-operator, present = tenant-scoped */
  tenantId?: string;
  /** ID of the user who granted this capability */
  grantedBy?: string;
  /** When this capability was granted */
  grantedAt?: Date;
  /** Reserved for future TTL enforcement — time-bounded / temporary grants. */
  expiresAt?: Date;
};

export type ISystemGrant = SystemGrant & {
  _id: string;
};
