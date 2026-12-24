import { isManageOnAll } from '@impz/api';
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

// Builds the client from the provider's config, with IMP_TOKEN for a token it leaves out. The url
// has no fallback, because the engine sees a change of url only in the config.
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

  const url = config.data.url;
  const token = pickSet(config.data.token, env['IMP_TOKEN']);

  if (url === undefined || url === '') {
    throw new Error("the provider has no impd URL: set the provider's url");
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

  // An impd from before 9.0.0 answers grants.list with names, which reads as every grant deleted.
  // It also drops a grant's scope and a secret's permissions unread, and grants everything.
  if (features.grantScopes !== true) {
    throw new Error(
      'this impd is older than 9.0.0, which the provider needs to read grants and to limit them; upgrade impd to the release of this provider',
    );
  }

  const identity = await callImpd('tokens.whoami', () => client.tokens.whoami());

  if (!isManageOnAll(identity)) {
    throw new Error(
      'the provider token does not manage every imp, so it sees only some imps; use a token with scope manage on every imp',
    );
  }

  return client;
}

function pickSet(...values: readonly (string | undefined)[]): string | undefined {
  return values.find((value) => value !== undefined && value !== '');
}
