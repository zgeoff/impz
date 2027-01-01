import { randomUUID } from 'node:crypto';
import { formatImpRef } from '@impz/api';
import type { Changed, Imp } from '@impz/api';
import { ORPCError } from '@impz/client';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { CommandIO } from '../cli/command-io';
import type { ImpClient } from '../config/create-imp-client';
import type { PublicAuthRequest } from '../parse/parse-public-auth';
import { waitWithProgress } from './wait-with-progress';

type CreateInput = Parameters<ImpClient['imps']['create']>[0];

type CreateClient = Pick<ImpClient, 'imps' | 'operations'>;

interface CreateRequest {
  readonly input: CreateInput;

  // the saved host that makes the imp, null for the default one
  readonly host: string | null;

  // how the caller exposes the imp once it runs, null when it doesn't
  readonly expose: PublicAuthRequest | null;
}

// Creates an imp and returns it once it runs.
export async function createImp(
  client: CreateClient,
  io: CommandIO,
  request: CreateRequest,
): Promise<Imp> {
  const begun = await startCreate(client, { ...request.input, retryKey: randomUUID() });

  const id = begun.operationID;
  const expose = request.expose;

  invariant(id !== null, 'a create stores its operation');

  const imp = expose === null ? null : await readImpRef(client, id, request.input);

  const ended = await waitWithProgress(client, io, {
    id,
    host: request.host,
    next: expose === null || imp === null ? undefined : formatExpose(imp, expose),
  });

  invariant(ended.impId !== null, 'a create names its imp');

  return client.imps.get({ name: ended.impId });
}

// A create whose answer was lost goes out once more. The retry key makes impd answer with the
// create it already started.
async function startCreate(
  client: Pick<ImpClient, 'imps'>,
  input: CreateInput,
): Promise<Changed<Imp>> {
  try {
    return await client.imps.create(input);
  } catch (error) {
    if (error instanceof ORPCError) {
      throw error;
    }

    return client.imps.create(input);
  }
}

// What a later command calls the new imp. Null when impd gave it a name and the connection broke
// before this could read it.
async function readImpRef(
  client: CreateClient,
  operationID: string,
  input: CreateInput,
): Promise<string | null> {
  if (input?.name !== undefined) {
    return formatImpRef({ project: input.project, name: input.name });
  }

  const read = await toSettledResult(client.operations.get({ id: operationID }));

  return read.status === 'fulfilled' ? read.value.impId : null;
}

function formatExpose(imp: string, expose: PublicAuthRequest): string {
  const user = expose.user === undefined ? '' : ` --user ${expose.user}`;

  return `expose ${imp} --auth ${expose.auth}${user}`;
}
