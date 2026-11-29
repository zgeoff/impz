import { readImpByName } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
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
  random: () => number = Math.random,
): Promise<string> {
  if (requested !== undefined) {
    return requested;
  }

  for (;;) {
    const picks = Array.from({ length: 4 }, () => random() * NAME_ALPHABET.length);
    const suffix = picks.map((pick) => NAME_ALPHABET[Math.floor(pick)]).join('');
    const name = `imp-${suffix}`;

    const taken = await readImpByName(context.db, name);

    if (taken === undefined && name !== readReservedName(context.config.https)) {
      return name;
    }
  }
}
