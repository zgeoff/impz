import type { openTableCore } from '../core/tables/open-table-core';
import { createMoves } from '../features/moves/create-moves';
import { createTrustBundle } from '../features/moves/trust/create-trust-bundle';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { PART_COLUMNS } from './generated-parts/part-columns';
import type { MovesAssembly } from './types';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

interface MovesCore extends Pick<Tables, 'openTables' | 'transact'> {
  readonly moves: MovesAssembly;
}

// The trust list is made apart, because the peer reads need it before any part starts.
export function assembleMoves(core: MovesCore) {
  const trust = createTrustBundle({
    openTables: core.openTables,
    transact: core.transact,
    readSelf: core.moves.readSelf,
    logUnreadable: (issuer) => {
      getImpdLogger('api').error(
        'trusted issuer {issuer} is not a host with keys, so it is left out',
        { issuer },
      );
    },
  });

  return { trust, part: createMoves({ ...core.moves, trust }) };
}
