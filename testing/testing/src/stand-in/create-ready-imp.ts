import type { Imp, ImpClient } from '@impz/client';
import { waitForOperation } from '@impz/client';
import invariant from 'tiny-invariant';

type WaitingClient = Parameters<typeof waitForOperation>[0];

interface CreatingClient extends WaitingClient {
  readonly imps: Pick<ImpClient['imps'], 'create' | 'get'>;
}

// Creates an imp, waits until it runs, and returns it. A create that fails throws its operation's
// error.
export async function createReadyImp(
  client: CreatingClient,
  input: Parameters<ImpClient['imps']['create']>[0] = {},
): Promise<Imp> {
  const begun = await client.imps.create(input);

  invariant(begun.operationID !== null, 'a create stores its operation');

  const ended = await waitForOperation(client, begun.operationID);

  invariant(ended.impId !== null, 'a create names its imp');

  return client.imps.get({ name: ended.impId });
}
