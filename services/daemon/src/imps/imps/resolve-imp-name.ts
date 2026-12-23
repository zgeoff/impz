import { formatHostLabel } from '@impz/api';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readAddressRefusal } from '../../platform/db/read-address-refusal';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { ImpHttpsConfig } from '../imps-config';
import { readReservedName } from './require-free-name';

interface NamingContext {
  readonly db: ImpDatabase;
  readonly config: { readonly https: ImpHttpsConfig | null };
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
    const name = `imp-${suffix}`;
    const label = formatHostLabel({ project, name });

    // an address that is too long stays so under every picked name, so the insert refuses it
    const refusal = await readAddressRefusal(context.db, { project, name, servicePorts });

    if (refusal?.kind !== 'taken' && label !== readReservedName(context.config.https)) {
      return name;
    }
  }
}
