import { formatHostLabel, formatImpRef, formatServiceLabel } from '@impz/api';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import { ImpdError } from '../../platform/errors/impd-error';
import { findHttpsLabel } from '../../platform/http/proxy/https-config';
import type { HttpsConfig } from '../../platform/http/proxy/https-config';

export function requireFreeName(
  https: Pick<HttpsConfig, 'domain' | 'apiHost'> | null,
  name: string | undefined,
  project: string | null = null,
  servicePorts: ServicePorts = {},
): void {
  const reserved = findHttpsLabel(https);

  if (reserved === null || https === null || name === undefined) {
    return;
  }

  const service = findReservedService({ project, name }, servicePorts, reserved);

  if (service !== undefined) {
    throw new ImpdError('BAD_REQUEST', {
      message: `service ${service} of imp ${formatImpRef({ project, name })} cannot have an address: ${https.apiHost} serves impd's API and dashboard (IMP_API_HOST); choose another service or imp name`,
    });
  }

  const label = formatHostLabel({ project, name });

  if (label !== reserved) {
    return;
  }

  throw new ImpdError('BAD_REQUEST', {
    message: `imp name ${name} is taken: ${https.apiHost} serves impd's API and dashboard (IMP_API_HOST), so an imp served at ${label} would share its host; choose another name`,
  });
}

// The service, of those with a port, that would be served at the reserved label.
export function findReservedService(
  imp: Readonly<{ project: string | null; name: string }>,
  servicePorts: ServicePorts,
  reserved: string | null,
): string | undefined {
  return Object.keys(servicePorts).find((each) => formatServiceLabel(imp, each) === reserved);
}
