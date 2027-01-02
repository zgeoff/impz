import { formatHostLabel, formatImpRef, formatServiceLabel } from '@impz/api';
import type { ServicePorts } from '../rows/service-ports-schema';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { findHttpsLabel } from './find-https-label';
import type { HttpsHosts } from './find-https-label';

// Refuses a name that clashes with the host of impd's own API.
export function checkFreeName(
  https: HttpsHosts | null,
  name: string | undefined,
  project: string | null = null,
  servicePorts: ServicePorts = {},
): Refused | null {
  const reserved = findHttpsLabel(https);

  if (reserved === null || https === null || name === undefined) {
    return null;
  }

  const service = findReservedService({ project, name }, servicePorts, reserved);

  if (service !== undefined) {
    return buildRefused(
      'BAD_REQUEST',
      `service ${service} of imp ${formatImpRef({ project, name })} cannot have an address: ${https.apiHost} serves impd's API and dashboard (IMP_API_HOST); choose another service or imp name`,
    );
  }

  const label = formatHostLabel({ project, name });

  return label === reserved
    ? buildRefused(
        'BAD_REQUEST',
        `imp name ${name} is taken: ${https.apiHost} serves impd's API and dashboard (IMP_API_HOST), so an imp served at ${label} would share its host; choose another name`,
      )
    : null;
}

// The service, of those with a port, that would be served at the reserved label.
export function findReservedService(
  imp: Readonly<{ project: string | null; name: string }>,
  servicePorts: ServicePorts,
  reserved: string | null,
): string | undefined {
  return Object.keys(servicePorts).find((each) => formatServiceLabel(imp, each) === reserved);
}
