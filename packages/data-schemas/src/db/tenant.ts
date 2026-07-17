import { getTenantId, SYSTEM_TENANT_ID } from '../config/tenantContext';
import { isTenantIsolationStrict, SYSTEM_GUC } from './config';

/** Thrown when strict isolation is on and an operation has no resolvable tenant. */
export class TenantIsolationError extends Error {
  constructor() {
    super('TENANT_ISOLATION_STRICT is enabled but no tenant context is set');
    this.name = 'TenantIsolationError';
  }
}

/**
 * Resolves the value to write into the {@link TENANT_GUC} session variable from the
 * active AsyncLocalStorage context: `SYSTEM_TENANT_ID` → {@link SYSTEM_GUC}, a real
 * tenant → itself, absent → `''`. Throws {@link TenantIsolationError} in strict mode
 * when no tenant is set, before any Postgres round trip.
 */
export function resolveTenantGuc(): string {
  const tenantId = getTenantId();
  if (tenantId === SYSTEM_TENANT_ID) {
    return SYSTEM_GUC;
  }
  if (tenantId == null || tenantId === '') {
    if (isTenantIsolationStrict()) {
      throw new TenantIsolationError();
    }
    return '';
  }
  return tenantId;
}

/**
 * Resolves the `tenant_id` value to persist on INSERT from the active context.
 * `''` when absent; `SYSTEM_TENANT_ID` is never stored (maps to `''`).
 */
export function getInsertTenantId(): string {
  const tenantId = getTenantId();
  if (tenantId == null || tenantId === SYSTEM_TENANT_ID) {
    return '';
  }
  return tenantId;
}
