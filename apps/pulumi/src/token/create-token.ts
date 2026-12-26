import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import { UNKNOWN, buildSecretValue, toSecretRef } from '../values';
import type { Props } from '../values';
import { TokenInputsSchema } from './token-inputs-schema';

export async function createToken(
  client: ImpClient,
  props: Props,
  isPreview: boolean,
): Promise<{ readonly id: string; readonly outs: Props }> {
  if (isPreview) {
    const name = props['name'];

    return {
      id: typeof name === 'string' ? name : UNKNOWN,
      outs: { ...props, secret: UNKNOWN, sshKeyFingerprints: UNKNOWN },
    };
  }

  const inputs = TokenInputsSchema.parse(props);
  const names = (inputs.grantable ?? []).map((ref) => toSecretRef(ref).name);

  const created = await callImpd('tokens.create', () =>
    client.tokens.create({
      name: inputs.name,
      ...(inputs.scope !== undefined && { scope: inputs.scope }),
      ...(inputs.grants !== undefined && { grants: inputs.grants }),
      ...(inputs.imps !== undefined && { imps: inputs.imps }),
      ...(inputs.sshKeys !== undefined && inputs.sshKeys.length > 0 && { sshKeys: inputs.sshKeys }),
      ...(names.length > 0 && { grantable: names }),
      ...(inputs.imageRefPrefix !== undefined && { imageRefPrefix: inputs.imageRefPrefix }),
    }),
  );

  return {
    id: inputs.name,
    outs: {
      ...props,
      secret: buildSecretValue(created.secret),
      sshKeyFingerprints: created.token.sshKeys.map((key) => key.fingerprint),
    },
  };
}
