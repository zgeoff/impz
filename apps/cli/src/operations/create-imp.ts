import { randomUUID } from 'node:crypto';
import type { Imp, Operation } from '@impz/api';
import { ORPCError } from '@impz/client';
import invariant from 'tiny-invariant';
import type { CommandIO } from '../cli/command-io';
import type { ImpClient } from '../config/create-imp-client';
import { waitWithProgress } from './wait-with-progress';

type CreateInput = Parameters<ImpClient['imps']['create']>[0];

interface CreateRequest {
  readonly input: CreateInput;

  // the saved host that makes the imp, null for the default one
  readonly host: string | null;
}

// Creates an imp and returns it once it runs.
export async function createImp(
  client: Pick<ImpClient, 'imps' | 'operations'>,
  io: CommandIO,
  request: CreateRequest,
): Promise<Imp> {
  const operation = await startCreate(client, { ...request.input, retryKey: randomUUID() });
  const ended = await waitWithProgress(client, io, { id: operation.id, host: request.host });

  invariant(ended.impId !== null, 'a create names its imp');

  return client.imps.get({ name: ended.impId });
}

// A create whose answer was lost goes out once more. The retry key makes impd answer with the
// create it already started.
async function startCreate(
  client: Pick<ImpClient, 'imps'>,
  input: CreateInput,
): Promise<Operation> {
  try {
    return await client.imps.create(input);
  } catch (error) {
    if (error instanceof ORPCError) {
      throw error;
    }

    return client.imps.create(input);
  }
}
