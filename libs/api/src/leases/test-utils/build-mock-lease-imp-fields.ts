import type { Imp } from '../../schemas/imp-schema';
import type { LEASE_IMP_FIELDS } from '../lease-imp-fields';

export function buildMockLeaseImpFields(): Pick<Imp, keyof typeof LEASE_IMP_FIELDS> {
  return { leases: { leases: [], otherCount: 0 } };
}
