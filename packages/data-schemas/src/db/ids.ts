import { v7 as uuidv7 } from 'uuid';

/**
 * Mints a fresh primary-key id. uuidv7 is required (not v4): its time-ordering
 * preserves the ObjectId-monotonic cursor tiebreakers the DAL pagination relies on.
 */
export function newId(): string {
  return uuidv7();
}
