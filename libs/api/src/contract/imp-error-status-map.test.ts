import { expect, test } from 'bun:test';
import { COMMON_ERROR_STATUSES } from '@orpc/client';
import { LEASE_ERROR_STATUS_MAP } from '../leases/lease-error-status-map';
import { IMP_ERROR_STATUS_MAP } from './imp-error-status-map';
import { IMP_ERRORS } from './imp-errors';

test('it gives each code of impz its HTTP status', () => {
  expect(IMP_ERROR_STATUS_MAP).toStrictEqual({
    RAM_BUDGET_EXCEEDED: 503,
    INVALID_STATE: 409,
    INVALID_RESUME: 409,
    DISK_FULL: 507,
    CHECKPOINT_BUDGET_EXCEEDED: 409,
    ...LEASE_ERROR_STATUS_MAP,
    AGENT_OUTDATED: 409,
    MOVING: 409,
    MINT_FAILED: 502,
  });
});

test('it names a status for every code of the error map that oRPC has no status for', () => {
  const known = { ...COMMON_ERROR_STATUSES, ...IMP_ERROR_STATUS_MAP };

  expect(Object.keys(IMP_ERRORS).filter((code) => !Object.hasOwn(known, code))).toStrictEqual([]);
});
