import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import { UNKNOWN, buildSecretValue } from '../values';
import type { Props } from '../values';
import { buildSecretAdd } from './build-secret-add';
import { buildSecretOuts } from './build-secret-outs';
import { requireSecretValue } from './require-secret-value';
import { SecretInputsSchema } from './secret-inputs-schema';

export async function createSecret(
  client: ImpClient,
  props: Props,
  isPreview: boolean,
): Promise<{ readonly id: string; readonly outs: Props }> {
  requireSecretValue(props);

  if (isPreview) {
    const name = props['name'];

    return {
      id: typeof name === 'string' ? name : UNKNOWN,
      outs: { ...props, value: buildSecretValue(props['value']), ref: UNKNOWN },
    };
  }

  const inputs = SecretInputsSchema.parse(props);

  const added = await callImpd('secrets.add', () =>
    client.secrets.add(buildSecretAdd(inputs, { isReplace: false, isRebind: false })),
  );

  return { id: inputs.name, outs: buildSecretOuts(props, inputs, added) };
}
