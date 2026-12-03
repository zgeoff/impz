import { createImpClient, readFeatures } from '@impz/client';
import type { ImpClient } from '@impz/client';
import * as z from 'zod';
import { callImpd } from '../impd/call-impd';
import { hasUnknown, parseProps } from '../values';

const ConfigSchema = z.object({
  url: z.string().optional(),
  token: z.string().optional(),
});

export type ImpzEnv = Readonly<Record<string, string | undefined>>;

// Builds the client from the provider's config, with IMP_URL and IMP_TOKEN for what it leaves out.
// A token for some imps sees only some of impd's state, so the token must reach every imp.
// Returns null when a preview doesn't know the config yet.
export async function configureImpd(inputs: unknown, env: ImpzEnv): Promise<ImpClient | null> {
  const props = parseProps(inputs);

  if (hasUnknown(props['url']) || hasUnknown(props['token'])) {
    return null;
  }

  const config = ConfigSchema.safeParse(props);

  if (!config.success) {
    throw new Error('the provider config takes a url and a token, both strings');
  }

  const url = pickSet(config.data.url, env['IMP_URL']);
  const token = pickSet(config.data.token, env['IMP_TOKEN']);

  if (url === undefined) {
    throw new Error("the provider has no impd URL: set the provider's url, or IMP_URL");
  }

  if (token === undefined) {
    throw new Error("the provider has no impd token: set the provider's token, or IMP_TOKEN");
  }

  const client = createImpClient({ url, token });

  const features = await callImpd('system.features', () => readFeatures(client));

  if (features.secretGenerations !== true) {
    throw new Error(
      'this impd does not report secretGenerations, which the provider needs to carry a rebind to each grant and token; upgrade impd to the release of this provider',
    );
  }

  const identity = await callImpd('tokens.whoami', () => client.tokens.whoami());

  if (identity.imps !== null) {
    throw new Error(
      'the provider token is limited to some imps, so it sees only some of impd state; use a token that reaches every imp',
    );
  }

  return client;
}

function pickSet(...values: readonly (string | undefined)[]): string | undefined {
  return values.find((value) => value !== undefined && value !== '');
}
