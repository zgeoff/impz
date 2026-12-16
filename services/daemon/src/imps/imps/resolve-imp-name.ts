import { formatHostLabel } from '@impz/api';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpsByLabel } from '../../platform/db/read-imps-by-label';
import type { ImpHttpsConfig } from '../imps-config';
import { readReservedName } from './require-free-name';

interface NamingContext {
  readonly db: ImpDatabase;
  readonly config: { readonly https: ImpHttpsConfig | null };
}

const NAME_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

export async function resolveImpName(
  context: NamingContext,
  requested: string | undefined,
  project: string | null,
  random: () => number = Math.random,
): Promise<string> {
  if (requested !== undefined) {
    return requested;
  }

  for (;;) {
    const picks = Array.from({ length: 4 }, () => random() * NAME_ALPHABET.length);
    const suffix = picks.map((pick) => NAME_ALPHABET[Math.floor(pick)]).join('');
    const name = `imp-${suffix}`;
    const label = formatHostLabel({ project, name });

    const holders = await readImpsByLabel(context.db, label);

    if (holders.length === 0 && label !== readReservedName(context.config.https)) {
      return name;
    }
  }
}
