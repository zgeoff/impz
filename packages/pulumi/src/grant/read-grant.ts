import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import { readIfPresent } from '../impd/read-if-present';
import type { ResourceState } from '../types';
import { toSecretRef, writeSecretRef } from '../values';
import type { Props } from '../values';
import { GrantInputsSchema } from './grant-inputs-schema';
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
  const prior = GrantInputsSchema.partial().parse(props);
  const priorSecret = prior.secret === undefined ? null : toSecretRef(prior.secret);

  const secrets = await callImpd('secrets.list', () => client.secrets.list());

  const current = secrets.find((candidate) => candidate.name === found.secret);

  const secret =
    priorSecret?.name === found.secret
      ? priorSecret
      : { name: found.secret, generation: current?.generation ?? null };

  const inputs: Props = {
    imp: parsedID.imp,
    secret: writeSecretRef(secret),
    ...(found.filter !== null && { filter: found.filter }),
  };

  return { id, inputs, props: inputs };
}
