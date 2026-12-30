import invariant from 'tiny-invariant';
import { createSetMoveReceive } from '../imp-ops/moves/create-set-move-receive';
import type { SetMoveReceive } from '../imp-ops/moves/create-set-move-receive';
import { createSetMoveStart } from '../imp-ops/moves/create-set-move-start';
import type { SetMoveStart, SetMoveStartParts } from '../imp-ops/moves/create-set-move-start';
import type { SetMoveReceiveParts } from '../imp-ops/moves/types';

type StartDeps = Parameters<typeof createSetMoveStart>[0];

type ReceiveDeps = Parameters<typeof createSetMoveReceive>[0];

type LinkDeps = Omit<StartDeps & ReceiveDeps, 'readParts'>;

export interface MoveOperationsLink {
  readonly moveStart: SetMoveStart & { readonly attach: (parts: SetMoveStartParts) => void };
  readonly moveReceive: SetMoveReceive & {
    readonly attach: (parts: SetMoveReceiveParts) => void;
  };
}

// The operation runner needs both sides of a move over a set before the moves are built, so each
// side takes its parts later.
export function createMoveOperationsLink(deps: Readonly<LinkDeps>): MoveOperationsLink {
  const attached: { start: SetMoveStartParts | null; receive: SetMoveReceiveParts | null } = {
    start: null,
    receive: null,
  };

  const start = createSetMoveStart({
    ...deps,
    readParts: () => {
      invariant(attached.start, 'a move started before the moves were built');

      return attached.start;
    },
  });

  const receive = createSetMoveReceive({
    ...deps,
    readParts: () => {
      invariant(attached.receive, 'a move was received before the moves were built');

      return attached.receive;
    },
  });

  return {
    moveStart: {
      ...start,
      attach: (parts) => {
        attached.start = parts;
      },
    },
    moveReceive: {
      ...receive,
      attach: (parts) => {
        attached.receive = parts;
      },
    },
  };
}
