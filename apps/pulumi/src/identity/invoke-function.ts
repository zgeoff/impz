import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import type { Props } from '../values';

// Runs one of the package's data sources and returns its outputs.
export async function invokeFunction(client: ImpClient, token: string): Promise<Props> {
  if (token !== 'impz:index:getIdentityJwks') {
    throw new Error(`the impz provider has no function ${token}`);
  }

  const document = await callImpd('identity.jwks', () => client.identity.jwks());

  return { document };
}
