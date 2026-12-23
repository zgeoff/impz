import { formatHostLabel, formatImpRef, formatServiceLabel } from '@impz/api';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpsByLabel } from '../../platform/db/read-imps-by-label';
import { readServiceByLabel } from '../../platform/db/read-service-by-label';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import { ImpdError } from '../../platform/errors/impd-error';
import type { ImpHttpsConfig } from '../imps-config';

export function readReservedName(https: ImpHttpsConfig | null): string | null {
  if (https === null || https.apiHost === https.domain) {
    return null;
  }

  return https.apiHost.slice(0, -(https.domain.length + 1));
}

export function requireFreeName(
  https: ImpHttpsConfig | null,
  name: string | undefined,
  project: string | null = null,
  servicePorts: ServicePorts = {},
): void {
  const reserved = readReservedName(https);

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

// An imp already named like the API host would lose its hostname to the API, so impd
// refuses to start until it is renamed or destroyed.
export async function requireNoImpNamedLikeApiHost(
  db: ImpDatabase,
  https: ImpHttpsConfig | null,
): Promise<void> {
  const reserved = readReservedName(https);
  const service = reserved === null ? undefined : await readServiceByLabel(db, reserved);

  if (https !== null && service !== undefined && service.imp.moveState !== 'receiving') {
    throw new Error(
      `IMP_API_HOST ${https.apiHost} is the hostname of service ${service.name} of imp ${formatImpRef(service.imp)}; remove that service, or choose another host`,
    );
  }

  const holders = reserved === null ? [] : await readImpsByLabel(db, reserved);

  // an abandoned incoming move leaves a receiving row that recovery removes later; any other
  // holder, whichever row comes first, would lose its hostname to the API
  const holder = holders.find((each) => each.moveState !== 'receiving');

  if (reserved === null || https === null || holder === undefined) {
    return;
  }

  throw new Error(
    `IMP_API_HOST ${https.apiHost} is the hostname of the imp ${formatImpRef(holder)}; destroy that imp, or choose another host`,
  );
}
