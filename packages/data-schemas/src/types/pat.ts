import type { TCreatePatResponse, TPersonalAccessToken } from 'librechat-data-provider';

export interface IPersonalAccessToken {
  _id: string;
  userId: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  lastUsedAt?: Date;
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  tenantId?: string;
}

export interface PatCreateData {
  userId: string;
  name: string;
  expiresAt?: Date | null;
}

/** Server-side mint result: the canonical wire response with `Date` timestamps before serialization. */
export type PatCreateResult = Omit<TCreatePatResponse, 'createdAt' | 'expiresAt'> & {
  createdAt: Date;
  expiresAt?: Date;
};

/** Server-side list item: the canonical wire token with `Date` timestamps before serialization. */
export type PatListItem = Omit<TPersonalAccessToken, 'lastUsedAt' | 'expiresAt' | 'createdAt'> & {
  lastUsedAt?: Date;
  expiresAt?: Date;
  createdAt: Date;
};
