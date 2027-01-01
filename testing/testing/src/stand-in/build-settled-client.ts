import type { Changed, Imp, ImpContract, UpdateResult } from '@impz/api';
import { ORPCError, OperationError, waitForOperation } from '@impz/client';
import type { RouterContractClient } from '@orpc/contract';
import invariant from 'tiny-invariant';

const CHANGES = ['start', 'stop', 'sleep', 'wake', 'update', 'remove'] as const;

type Client = RouterContractClient<ImpContract>;

type Change = (typeof CHANGES)[number];

type SettledCall<Name extends Change, Result> = (
  input: Omit<Parameters<Client['imps'][Name]>[0], 'waitSeconds'>,
  options?: Parameters<Client['imps'][Name]>[1],
) => Promise<Result>;

type SettledChanges = {
  readonly [Name in 'start' | 'stop' | 'sleep' | 'wake']: SettledCall<Name, Imp>;
} & {
  readonly update: SettledCall<'update', UpdateResult>;

  // the answer that impd gives at the end, since a removal leaves no imp to return
  readonly remove: SettledCall<'remove', Changed<null>>;
};

export type SettledClient = Omit<Client, 'imps'> & {
  readonly imps: Omit<Client['imps'], Change> & SettledChanges;
};

const WAITS = { waitSeconds: 25 } as const;

// A client whose start, stop, sleep, wake and update return the imp once that is done, and whose
// remove returns once the imp is gone, for the tests that only need the imp in that state. A change
// that failed throws its code, its message and its operation's ID, whenever it ended.
export function buildSettledClient(client: Client): SettledClient {
  const waitForEnd = async (changed: Changed<unknown>) => {
    const operationId = changed.operationID;

    invariant(operationId !== null, 'work that runs or failed has an operation');

    if (changed.state !== 'running') {
      throw new ORPCError(changed.error?.code ?? changed.state, {
        message: changed.error?.message,
        data: { operationId },
      });
    }

    try {
      return await waitForOperation(client, operationId);
    } catch (error) {
      if (error instanceof OperationError) {
        throw new ORPCError(error.code, { message: error.message, data: { operationId } });
      }

      throw error;
    }
  };

  const settle = async (answer: Promise<Changed<UpdateResult>>): Promise<UpdateResult> => {
    const changed = await answer;

    if (changed.result !== null) {
      return changed.result;
    }

    const ended = await waitForEnd(changed);

    invariant(ended.impId !== null, 'a change of an imp names it');

    return client.imps.get({ name: ended.impId });
  };

  const imps = client.imps;

  const changes: SettledChanges = {
    start: (input, options) => settle(imps.start({ ...WAITS, ...input }, options)),
    stop: (input, options) => settle(imps.stop({ ...WAITS, ...input }, options)),
    sleep: (input, options) => settle(imps.sleep({ ...WAITS, ...input }, options)),
    wake: (input, options) => settle(imps.wake({ ...WAITS, ...input }, options)),
    update: (input, options) => settle(imps.update({ ...WAITS, ...input }, options)),
    remove: async (input, options) => {
      const removed = await imps.remove({ ...WAITS, ...input }, options);

      if (removed.state !== 'succeeded') {
        await waitForEnd(removed);
      }

      return { ...removed, state: 'succeeded', result: null, error: null };
    },
  };

  // the calls of an oRPC client come from a proxy, so a spread would lose them
  const settled: object = new Proxy(imps, {
    get: (target, name) => {
      const source = Object.hasOwn(changes, name) ? changes : target;
      const found: unknown = Reflect.get(source, name);

      return found;
    },
  });

  invariant(isSettled(settled));

  return { ...client, imps: settled };
}

function isSettled(imps: object): imps is SettledClient['imps'] {
  return CHANGES.every((change) => typeof Reflect.get(imps, change) === 'function');
}
