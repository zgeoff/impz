import type { Changed, Imp, UpdateResult } from '@impz/api';
import type { CallOptions } from '../types';
import { waitForChangeEnd } from './wait-for-change-end';
import type { ChangeWaitOptions } from './wait-for-change-end';

interface ImpReference {
  readonly name: string;
}

type ChangingClient = Parameters<typeof waitForChangeEnd>[0] & {
  readonly imps: {
    readonly get: (input: ImpReference, options?: CallOptions) => Promise<Imp>;
  };
};

// Waits for the end of a start, a sleep, a stop or an update that impd answered, and returns the
// imp after it. Throws as `waitForChangeEnd` does when the change failed.
export async function waitForImpChange(
  client: ChangingClient,
  changed: Changed<UpdateResult>,
  options: ChangeWaitOptions = {},
): Promise<UpdateResult> {
  if (changed.result !== null) {
    return changed.result;
  }

  const ended = await waitForChangeEnd(client, changed, options);

  if (ended === null || ended.impID === null) {
    throw new Error('impd gave neither the imp that it changed nor its ID');
  }

  const callOptions = options.signal === undefined ? {} : { signal: options.signal };

  return client.imps.get({ name: ended.impID }, callOptions);
}
