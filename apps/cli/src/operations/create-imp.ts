import { randomUUID } from 'node:crypto';
import type { Imp, Operation } from '@impz/api';
import { ORPCError } from '@impz/client';
import invariant from 'tiny-invariant';
import type { CommandIO } from '../cli/command-io';
import type { ImpClient } from '../config/create-imp-client';
import type { PublicAuthRequest } from '../parse/parse-public-auth';
import { waitWithProgress } from './wait-with-progress';

type CreateInput = Parameters<ImpClient['imps']['create']>[0];

interface CreateRequest {
  readonly input: CreateInput;

  // the saved host that makes the imp, null for the default one
  readonly host: string | null;

  // how the caller exposes the imp once it runs, null when it doesn't
  readonly expose: PublicAuthRequest | null;
}

// Creates an imp and returns it once it runs.
export async function createImp(
  client: Pick<ImpClient, 'imps'> & Parameters<typeof waitWithProgress>[0],
  io: CommandIO,
  request: CreateRequest,
): Promise<Imp> {
  const operation = await startCreate(client, { ...request.input, retryKey: randomUUID() });

  const imp = operation.impId ?? request.input?.name;
  const expose = request.expose;

  const ended = await waitWithProgress(client, io, {
    id: operation.id,
    host: request.host,
    next: expose === null || imp === undefined ? undefined : formatExpose(imp, expose),
  });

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

function formatExpose(imp: string, expose: PublicAuthRequest): string {
  const user = expose.user === undefined ? '' : ` --user ${expose.user}`;

  return `expose ${imp} --auth ${expose.auth}${user}`;
}
