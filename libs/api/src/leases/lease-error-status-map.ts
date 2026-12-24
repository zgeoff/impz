import type { LEASE_ERRORS } from './lease-errors';

export const LEASE_ERROR_STATUS_MAP = {
  LEASED: 409,
  LEASE_NOT_HELD: 409,
} as const satisfies Record<keyof typeof LEASE_ERRORS, number>;
