import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

export function buildUffdDeviceRefusal(): Refused {
  return buildRefused(
    'PRECONDITION_FAILED',
    'IMP_HUGE_PAGES=2M needs /dev/userfaultfd in the host container, and it has none: the host needs Linux 6.1 or later, and the container needs the device passed in',
  );
}
