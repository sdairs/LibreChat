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

export interface PatCreateResult {
  id: string;
  name: string;
  keyPrefix: string;
  token: string;
  createdAt: Date;
  expiresAt?: Date;
}

export interface PatListItem {
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt?: Date;
  expiresAt?: Date;
  createdAt: Date;
}
