import invariant from 'tiny-invariant';
import { isArtifactHolder } from '../core/files/artifacts/is-artifact-holder';
import type { ArtifactHolder } from '../core/files/artifacts/types';
import type { Holder } from '../core/files/types';
import type { openTableCore } from '../core/tables/open-table-core';

export function createMoveFileHolds(
  core: Pick<Awaited<ReturnType<typeof openTableCore>>, 'openHolds'>,
) {
  const holds = core.openHolds('set');

  return {
    // the holder of every file of a ticket, a guest's memory included
    buildTicketHolder: (ticket: string): Holder & ArtifactHolder => {
      const holder = holds.buildHolder(`ticket/${ticket}`);

      invariant(isArtifactHolder(holder), 'Expected a compatible set holder.');

      return holder;
    },
  };
}
