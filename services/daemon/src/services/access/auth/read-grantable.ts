import { isScopedManager } from '@impz/api';
import type { AccessGrant } from '@impz/api';
import type { GrantableSecret } from '../../../api/types';
import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import { buildNotFoundRefusal } from '../build-not-found-refusal';
import type { ReadGeneration } from './types';

// Pins each secret that a token may grant to the generation it has now.
export async function readGrantable(
  readGeneration: ReadGeneration,
  names: readonly string[],
  grants: readonly AccessGrant[],
): Promise<GrantableSecret[] | Refused> {
  if (names.length === 0) {
    return [];
  }

  if (!isScopedManager(grants)) {
    return buildRefused(
      'BAD_REQUEST',
      'a token that may grant secrets needs a manage grant and none on all imps',
    );
  }

  const grantable: GrantableSecret[] = [];

  for (const name of names) {
    const generation = await readGeneration(name);

    if (generation === undefined) {
      return buildNotFoundRefusal('secret', name);
    }

    grantable.push({ name, generation });
  }

  return grantable;
}
