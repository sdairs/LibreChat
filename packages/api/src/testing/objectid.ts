import { randomBytes } from 'node:crypto';

/**
 * Test-only stand-in for the retired Mongo-era `Types.ObjectId`: generates the
 * same 24-hex id shape so spec fixtures and format assertions stay unchanged.
 */
export class ObjectId {
  private readonly hex: string;

  constructor(hex?: string) {
    this.hex = hex ?? randomBytes(12).toString('hex');
  }

  toString(): string {
    return this.hex;
  }

  toHexString(): string {
    return this.hex;
  }

  toJSON(): string {
    return this.hex;
  }
}
