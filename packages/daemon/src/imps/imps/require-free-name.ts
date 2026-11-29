import { readImpByName } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import type { ImpHttpsConfig } from '../imps-config';

export function readReservedName(https: ImpHttpsConfig | null): string | null {
  if (https === null || https.apiHost === https.domain) {
    return null;
  }

  return https.apiHost.slice(0, -(https.domain.length + 1));
}

export function requireFreeName(https: ImpHttpsConfig | null, name: string | undefined): void {
  const reserved = readReservedName(https);

  if (reserved === null || https === null || name !== reserved) {
    return;
  }

  throw new ImpdError('BAD_REQUEST', {
    message: `imp name ${name} is taken: ${https.apiHost} serves impd's API and dashboard (IMP_API_HOST), so an imp named ${name} would share its host`,
  });
}

// An imp already named like the API host would lose its hostname to the API, so impd
// refuses to start until it is renamed or destroyed.
export async function requireNoImpNamedLikeApiHost(
  db: ImpDatabase,
  https: ImpHttpsConfig | null,
): Promise<void> {
  const reserved = readReservedName(https);
  const holder = reserved === null ? undefined : await readImpByName(db, reserved);

  // an abandoned incoming move leaves a receiving row that recovery removes later
  if (
    reserved === null ||
    https === null ||
    holder === undefined ||
    holder.moveState === 'receiving'
  ) {
    return;
  }

  throw new Error(
    `IMP_API_HOST ${https.apiHost} is the hostname of the imp ${reserved}; destroy that imp, or choose another host`,
  );
}
