import type { ImpClient } from '../create-imp-client';

type MoveTicket = Awaited<ReturnType<ImpClient['moves']['status']>>;

interface WaitForMoveOptions {
  // ends the wait and leaves the move under way
  readonly signal?: AbortSignal;
}

// how long impd holds one answer back while the move stays in its phase
const WAIT_SECONDS = 25;

// Waits for the move to end on the host that the client calls, however long it takes, and returns
// its last ticket. `why` is null there when the imp moved.
export async function waitForMove(
  client: Pick<ImpClient, 'moves'>,
  ticket: string,
  options: WaitForMoveOptions = {},
): Promise<MoveTicket> {
  const callOptions = options.signal === undefined ? {} : { signal: options.signal };

  for (;;) {
    // a caller's own fetch may ignore the signal
    options.signal?.throwIfAborted();

    const move = await client.moves.status({ ticket, waitSeconds: WAIT_SECONDS }, callOptions);

    if (!move.isOpen) {
      return move;
    }
  }
}
