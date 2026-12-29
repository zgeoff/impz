import { expect, test } from 'bun:test';
import { COMMON_ERROR_STATUSES } from '@orpc/client';
import { IMP_ERROR_STATUS_MAP } from './imp-error-status-map';
import { CAPTURE_ERRORS, IMP_ERRORS, LEGACY_ERRORS, RESTORE_ERRORS } from './imp-errors';

test('it gives each code of impz its HTTP status', () => {
  const existing = Object.entries(IMP_ERROR_STATUS_MAP).filter(
    ([code]) =>
      Object.hasOwn(LEGACY_ERRORS, code) ||
      Object.hasOwn(RESTORE_ERRORS, code) ||
      Object.hasOwn(CAPTURE_ERRORS, code),
  );

  expect(Object.fromEntries(existing)).toStrictEqual({
    RAM_BUDGET_EXCEEDED: 503,
    INVALID_STATE: 409,
    INVALID_RESUME: 409,
    DISK_FULL: 507,
    FREEZE_LOST: 409,
    CHECKPOINT_BUDGET_EXCEEDED: 409,
    AGENT_OUTDATED: 409,
    MOVING: 409,
    PARKED: 409,
    MINT_FAILED: 502,
    FILES_MISSING: 409,
    TOO_LATE: 409,
  });
});

test('it names a status for every code of the error map that oRPC has no status for', () => {
  const known = { ...COMMON_ERROR_STATUSES, ...IMP_ERROR_STATUS_MAP };

  expect(Object.keys(IMP_ERRORS).filter((code) => !Object.hasOwn(known, code))).toStrictEqual([]);
});
