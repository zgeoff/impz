import type { Changed, Imp, ImpContract } from '@impz/api';
import { ORPCError, waitForOperation } from '@impz/client';
import type { RouterContractClient } from '@orpc/contract';
import invariant from 'tiny-invariant';

const LIFE_ACTIONS = ['start', 'stop', 'sleep', 'wake'] as const;

type Client = RouterContractClient<ImpContract>;

type LifeAction = (typeof LIFE_ACTIONS)[number];

type SettledLife = {
  readonly [Action in LifeAction]: (
    input: Omit<Parameters<Client['imps'][Action]>[0], 'waitSeconds'>,
    options?: Parameters<Client['imps'][Action]>[1],
  ) => Promise<Imp>;
};

export type SettledClient = Omit<Client, 'imps'> & {
  readonly imps: Omit<Client['imps'], LifeAction> & SettledLife;
};

const WAITS = { waitSeconds: 25 } as const;

// A client whose start, stop, sleep and wake return the imp once that is done, for the tests that
// only need the imp in that state. A change that failed throws its code and message.
export function buildSettledClient(client: Client): SettledClient {
  const settle = async (answer: Promise<Changed<Imp>>): Promise<Imp> => {
    const changed = await answer;

    if (changed.result !== null) {
      return changed.result;
    }

    if (changed.state !== 'running') {
      throw new ORPCError(changed.error?.code ?? changed.state, {
        message: changed.error?.message,
      });
    }

    invariant(changed.operationID !== null, 'work that runs has an operation');

    const ended = await waitForOperation(client, changed.operationID);

    invariant(ended.impId !== null, 'a change of an imp names it');

    return client.imps.get({ name: ended.impId });
  };

  const imps = client.imps;

  const life: SettledLife = {
    start: (input, options) => settle(imps.start({ ...WAITS, ...input }, options)),
    stop: (input, options) => settle(imps.stop({ ...WAITS, ...input }, options)),
    sleep: (input, options) => settle(imps.sleep({ ...WAITS, ...input }, options)),
    wake: (input, options) => settle(imps.wake({ ...WAITS, ...input }, options)),
  };

  // the calls of an oRPC client come from a proxy, so a spread would lose them
  const settled: object = new Proxy(imps, {
    get: (target, name) => {
      const source = Object.hasOwn(life, name) ? life : target;
      const found: unknown = Reflect.get(source, name);

      return found;
    },
  });

  invariant(isSettled(settled));

  return { ...client, imps: settled };
}

function isSettled(imps: object): imps is SettledClient['imps'] {
  return LIFE_ACTIONS.every((action) => typeof Reflect.get(imps, action) === 'function');
}
