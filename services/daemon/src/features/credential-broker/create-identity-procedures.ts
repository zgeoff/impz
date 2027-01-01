import type { IdentityTrustDocument } from '@impz/api';
import { match } from 'ts-pattern';
import type { Handlers } from '../../api/types';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { ImpdError } from '../../platform/errors/impd-error';
import type { Identity } from './identity/load-or-create-identity';

export type IdentityKeys = Pick<Identity, 'issuer' | 'readDocument' | 'stageKey'>;

// `identity` is null while impd has no issuer.
export function createIdentityProcedures(
  identity: IdentityKeys | null,
): Handlers<'credential-broker'>['identity'] {
  return {
    jwks: () => Promise.resolve(identity?.readDocument() ?? buildIdentityOffRefusal()),
    stageKey: async (input, call) => {
      await call.readCaller();

      return identity === null ? buildIdentityOffRefusal() : stageKey(identity, input.at);
    },
  };
}

function buildIdentityOffRefusal(): Refused {
  return buildRefused(
    'PRECONDITION_FAILED',
    'identity is off on this impd; set IMP_IDENTITY_ISSUER and restart it',
  );
}

function stageKey(identity: IdentityKeys, at: Date): IdentityTrustDocument | Refused {
  const atSeconds = Math.floor(at.getTime() / 1000);

  return match(identity.stageKey(atSeconds))
    .with({ kind: 'staged' }, () => identity.readDocument())
    .with({ kind: 'already-staged' }, () => {
      // a returned CONFLICT must name a resource of the API, and a key change is none
      throw new ImpdError('CONFLICT', {
        message:
          'a key change is already staged; it has no cancel, and the next stage waits for its switch time',
      });
    })
    .with({ kind: 'not-in-future' }, () =>
      buildRefused('BAD_REQUEST', 'the switch time must be in the future'),
    )
    .exhaustive();
}
