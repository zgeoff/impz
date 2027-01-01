import type { Changed, Imp, ImpState, Operation } from '@impz/api';
import { ORPCError } from '@orpc/client';
import type { CallOptions } from '../types';
import { OperationError } from './operation-error';
import { waitForOperation } from './wait-for-operation';

interface ImpReference {
  readonly name: string;
}

type ChangingClient = Parameters<typeof waitForOperation>[0] & {
  readonly imps: {
    readonly get: (input: ImpReference, options?: CallOptions) => Promise<Imp>;
  };
};

interface ChangeWaitOptions {
  // the state that the change brings the imp to
  readonly wanted: ImpState;
  readonly signal?: AbortSignal | undefined;

  // how the caller waits for an operation, to show its progress
  readonly waitFor?: ((id: string) => Promise<Operation>) | undefined;
}

// Waits for the end of a start, a sleep or a stop that impd answered, and returns the imp after it.
// Throws an ORPCError or an OperationError, with the code and the message, when the change failed.
export async function waitForImpChange(
  client: ChangingClient,
  changed: Changed<Imp>,
  options: ChangeWaitOptions,
): Promise<Imp> {
  if (changed.result !== null) {
    return changed.result;
  }

  if (changed.state !== 'running' || changed.operationID === null) {
    throw new ORPCError(changed.error?.code ?? changed.state, {
      message: changed.error?.message ?? `the change ended ${changed.state}`,
    });
  }

  const callOptions = options.signal === undefined ? {} : { signal: options.signal };
  const waitFor = options.waitFor ?? ((id: string) => waitForOperation(client, id, callOptions));

  const ended = await readEnd(waitFor(changed.operationID));

  if (ended.operation.impId === null) {
    throw new OperationError(ended.operation);
  }

  // an imp whose memory doesn't load boots cold, in an operation of its own
  const imp = await client.imps.get({ name: ended.operation.impId }, callOptions);

  if (ended.failure !== null && imp.state !== options.wanted) {
    throw ended.failure;
  }

  return imp;
}

interface ChangeEnd {
  readonly operation: Operation;
  readonly failure: OperationError | null;
}

async function readEnd(waiting: Promise<Operation>): Promise<ChangeEnd> {
  try {
    return { operation: await waiting, failure: null };
  } catch (error) {
    if (error instanceof OperationError) {
      return { operation: error.operation, failure: error };
    }

    throw error;
  }
}
