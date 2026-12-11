import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import { requireGrantScopes } from '../impd/require-grant-scopes';
import { toSecretRef } from '../values';
import type { Props } from '../values';
import { GrantInputsSchema } from './grant-inputs-schema';

// Create and update both add the grant. The filter is null when the program sets none, so a grant
// that exists takes the program's filter, and the scope replaces the grant's old one, and the generation makes impd refuse the grant when
// another writer rebound the secret since the plan.
export async function addGrant(
  client: ImpClient,
  props: Props,
  isPreview: boolean,
): Promise<{ readonly id: string; readonly outs: Props }> {
  if (isPreview) {
    return { id: buildGrantID(props['imp'], props['secret']), outs: props };
  }

  const inputs = GrantInputsSchema.parse(props);
  const secret = toSecretRef(inputs.secret);

  if (inputs.scope !== undefined) {
    await requireGrantScopes(client, 'grant the whole installation');
  }

  await callImpd('grants.add', () =>
    client.grants.add({
      name: inputs.imp,
      secret: secret.name,
      filter: inputs.filter ?? null,
      ...(inputs.scope !== undefined && { scope: inputs.scope }),
      ...(secret.generation !== null && { generation: secret.generation }),
    }),
  );

  return { id: `${inputs.imp}/${secret.name}`, outs: props };
}

function buildGrantID(imp: unknown, secret: unknown): string {
  const parsed = GrantInputsSchema.pick({ imp: true, secret: true }).safeParse({ imp, secret });

  return parsed.success ? `${parsed.data.imp}/${toSecretRef(parsed.data.secret).name}` : 'unknown';
}
