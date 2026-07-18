import type { SortSpec } from './db';

export interface IToken {
  _id: string;
  userId: string;
  email?: string;
  type?: string;
  identifier?: string;
  token: string;
  createdAt: Date;
  expiresAt: Date;
  metadata?: Map<string, unknown>;
  tenantId?: string;
}

export interface TokenCreateData {
  /** Owning user id. Absent for invite tokens, which are minted before the user exists. */
  userId?: string | null;
  email?: string;
  type?: string;
  identifier?: string;
  token: string;
  expiresIn: number;
  metadata?: Record<string, unknown> | Map<string, unknown>;
}

export interface TokenQuery {
  userId?: string;
  token?: string;
  email?: string | null;
  type?: string | null;
  identifier?: string | RegExp | null;
}

export interface TokenUpdateData {
  email?: string;
  type?: string;
  identifier?: string;
  token?: string;
  expiresAt?: Date;
  expiresIn?: number;
  metadata?: Record<string, unknown> | Map<string, unknown>;
}

export interface TokenDeleteResult {
  deletedCount?: number;
}

export interface TokenQueryOptions {
  sort?: SortSpec;
  /** Accepted for call-site parity; field selection is not applied by the DAL read. */
  projection?: Record<string, number>;
  lean?: boolean;
}
