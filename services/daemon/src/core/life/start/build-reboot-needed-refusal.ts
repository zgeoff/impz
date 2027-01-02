import { buildRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';

export function buildRebootNeededRefusal(name: string): Refused {
  return buildRefused(
    'PRECONDITION_FAILED',
    `the host needs a reboot: a kernel oops holds the disk of ${name}; reboot the host, then start it`,
  );
}
