import { formatImpRef } from '@impz/api';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused } from '../core/tables/refused';
import type { Claim } from '../core/write-imp/claim';
import type { Imp } from '../core/write-imp/imp';
import { MOVING_RETRY_AFTER_S } from '../platform/errors/build-not-found-error';

// The claims that a move puts on its imp. Each names its ticket: `leaving/` while the imp is on
// offer, `gone/` once another host owns it, and `arriving/` where it comes in.
export function createMoveClaims(
  core: Pick<Awaited<ReturnType<typeof openTableCore>>, 'openClaims'>,
) {
  const claims = core.openClaims({
    feature: 'moves',

    // a claim and its ticket change in one transaction, and the tickets settle both once they open
    recover: () => Promise.resolve(),
  });

  const buildClaim = (key: string, imp: Readonly<Pick<Imp, 'name' | 'project'>>): Claim => {
    const handed = key.startsWith('gone/');
    const arriving = key.startsWith('arriving/');
    const name = formatImpRef(imp);

    const refusal = arriving
      ? buildRefused('ARRIVING', `${name} is arriving from another host`, { name })
      : buildRefused(
          'MOVING',
          `${name} is moving between hosts; try again in ${MOVING_RETRY_AFTER_S} s`,
          { retryAfterS: MOVING_RETRY_AFTER_S },
        );

    return {
      token: claims.buildToken(key),
      ownerMay: handed ? 'remove' : 'keep',
      isHidden: handed || arriving,
      refusal: handed
        ? buildRefused('MOVED', 'Another host owns this imp. Use the destination host.', { name })
        : refusal,
    };
  };

  return { buildClaim, buildToken: claims.buildToken };
}
