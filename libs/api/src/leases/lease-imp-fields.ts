import { LeaseSummarySchema } from './lease-schema';

// what leases add to an imp, each optional: an impd that predates a field leaves it out
export const LEASE_IMP_FIELDS = {
  leases: LeaseSummarySchema.optional(),
};
