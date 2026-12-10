import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import { requireGrantScopes } from '../impd/require-grant-scopes';
import type { ResourceChange } from '../types';
import { UNKNOWN, buildSecretValue, splitUnknown } from '../values';
import type { Props } from '../values';
import { buildSecretAdd } from './build-secret-add';
import { buildSecretOuts } from './build-secret-outs';
import { buildCanonicalBinding, isRebind } from './canonical-binding';
import { hasPermissions } from './has-permissions';
import { requireSecretValue } from './require-secret-value';
import { SecretInputsSchema } from './secret-inputs-schema';
import { SecretStateSchema } from './secret-state-schema';

export async function updateSecret(
  client: ImpClient,
  change: ResourceChange,
): Promise<{ readonly outs: Props }> {
  const news = change.news;

  requireSecretValue(news);

  const old = SecretStateSchema.parse(change.olds);

  if (change.isPreview) {
    return { outs: buildPreviewOuts(old, news) };
  }

  const next = SecretInputsSchema.parse(news);

  const isRebinding = isRebind(
    buildCanonicalBinding(old.binding),
    buildCanonicalBinding(next.binding),
  );

  if (hasPermissions(next)) {
    await requireGrantScopes(
      client,
      'drop the permissions unread and give each token every permission',
    );
  }

  const added = await callImpd('secrets.add', () =>
    client.secrets.add(buildSecretAdd(next, { isReplace: true, isRebind: isRebinding })),
  );

  return { outs: buildSecretOuts(news, next, added) };
}

// A rebind gives the secret a new generation, which a preview can't tell, so each Grant and
// Token that holds the ref shows an update in the plan. A rotation keeps the generation.
function buildPreviewOuts(old: ReturnType<typeof SecretStateSchema.parse>, news: Props): Props {
  const split = splitUnknown(news);
  const known = split.known;
  const unknownKeys = split.unknownKeys;
  const next = SecretInputsSchema.pick({ binding: true }).strip().safeParse(known);

  const isRebinding =
    unknownKeys.has('binding') ||
    !next.success ||
    isRebind(buildCanonicalBinding(old.binding), buildCanonicalBinding(next.data.binding));

  return {
    ...news,
    value: buildSecretValue(news['value']),
    ref: { name: old.ref.name, generation: isRebinding ? UNKNOWN : old.ref.generation },
    ...(old.status !== undefined && { status: old.status }),
  };
}
