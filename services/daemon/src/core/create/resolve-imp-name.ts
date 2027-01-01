import { formatHostLabel } from '@impz/api';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readAddressRefusal } from '../../platform/db/read-address-refusal';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import { GENERATED_NAME_PREFIX } from './constants';
import { findHttpsLabel } from './find-https-label';
import type { HttpsHosts } from './find-https-label';
import { findReservedService } from './require-free-name';

interface NamingContext {
  readonly db: ImpDatabase;
  readonly config: { readonly https: HttpsHosts | null };
}

interface ImpPlace {
  readonly project: string | null;

  // the ports of the services the imp starts with, whose addresses hold its name too
  readonly servicePorts?: ServicePorts | undefined;
}

const NAME_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

export async function resolveImpName(
  context: NamingContext,
  requested: string | undefined,
  place: Readonly<ImpPlace>,
  random: () => number = Math.random,
): Promise<string> {
  if (requested !== undefined) {
    return requested;
  }

  const project = place.project;
  const servicePorts = place.servicePorts ?? {};

  for (;;) {
    const picks = Array.from({ length: 4 }, () => random() * NAME_ALPHABET.length);
    const suffix = picks.map((pick) => NAME_ALPHABET[Math.floor(pick)]).join('');
    const name = `${GENERATED_NAME_PREFIX}${suffix}`;
    const label = formatHostLabel({ project, name });

    // an address that is too long stays so under every picked name, so the insert refuses it
    const refusal = await readAddressRefusal(context.db, { project, name, servicePorts });

    const reserved = findHttpsLabel(context.config.https);

    const isReserved =
      label === reserved ||
      findReservedService({ project, name }, servicePorts, reserved) !== undefined;

    if (refusal?.kind !== 'taken' && !isReserved) {
      return name;
    }
  }
}
