import type { PrincipalType } from 'librechat-data-provider';

export interface ResolvedPrincipal {
  principalType: PrincipalType;
  principalId?: string;
}
