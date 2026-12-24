import { LeaseSummarySchema } from './lease-schema';

export const LEASE_ERRORS = {
  LEASED: { message: 'The imp is leased', data: LeaseSummarySchema },
  LEASE_NOT_HELD: { message: 'The caller holds no such lease' },
} as const;
