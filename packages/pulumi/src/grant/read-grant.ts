import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import { readIfPresent } from '../impd/read-if-present';
import type { ResourceState } from '../types';
import { toSecretRef, writeSecretRef } from '../values';
import type { Props } from '../values';
import { GrantStateSchema } from './grant-state-schema';
import { parseGrantID } from './parse-grant-id';

export async function readGrant(
  client: ImpClient,
  id: string,
  props: Props,
): Promise<ResourceState | null> {
  const parsedID = parseGrantID(id);

  if (parsedID === null) {
    throw new Error(`a grant's ID is <imp>/<secret name>, and ${id} is not`);
  }

  const grants = await readIfPresent('grants.details', () =>
    client.grants.details({ name: parsedID.imp }),
  );

  const found = grants?.find((grant) => grant.secret === parsedID.secret);

  if (found === undefined) {
    return null;
  }

  // impd keeps no generation for a grant, so the state's reference stays
  const prior = GrantStateSchema.partial().parse(props);
  const priorSecret = prior.secret === undefined ? null : toSecretRef(prior.secret);

  // only a grant that state holds no reference for needs impd's current generation, as after an
  // import
  const secret =
    priorSecret?.name === found.secret
      ? priorSecret
      : { name: found.secret, generation: await readGeneration(client, found.secret) };

  const inputs: Props = {
    imp: parsedID.imp,
    secret: writeSecretRef(secret),
    ...(found.filter !== null && { filter: found.filter }),
    ...(found.scope !== null && { scope: found.scope }),
  };

  return { id, inputs, props: inputs };
}

async function readGeneration(client: ImpClient, name: string): Promise<string | null> {
  const secrets = await callImpd('secrets.list', () => client.secrets.list());

  return secrets.find((candidate) => candidate.name === name)?.generation ?? null;
}
