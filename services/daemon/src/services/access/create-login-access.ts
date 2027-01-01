import type { ImpRef } from '@impz/api';
import type { Caller } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import type { Imp } from '../../core/write-imp/imp';
import { createLoginKeys } from './auth/login-keys';
import { readEndSignal } from './auth/read-end-signal';
import type { Revocations } from './auth/revocations';
import { buildCallerAccess } from './build-caller-access';
import { buildNamedAttributes } from './build-named-attributes';
import { isImpVisible } from './principal/is-imp-visible';

type LoginKeysDeps = Parameters<typeof createLoginKeys>[0];

interface LoginAccessDeps extends LoginKeysDeps {
  readonly revocations: Pick<Revocations, 'readSignal'>;
  readonly now: () => number;
}

interface KeyCaller {
  readonly caller: Caller;

  // whether the key signed these bytes
  readonly verify: (data: Buffer, signature: Buffer, hash?: string) => boolean;
}

interface LoginNeed {
  readonly scope: 'exec';
}

interface LoginAccess {
  // a listed key is no proof: only its signature is
  readonly readKeyCaller: (publicKey: Buffer) => KeyCaller | null;

  // decides on the name alone, before the imp is read
  readonly couldReach: (caller: Caller, reference: string, ref: ImpRef) => boolean;
  readonly decideImp: (caller: Caller, imp: Imp, need: LoginNeed) => Refused | null;
}

export function createLoginAccess(deps: LoginAccessDeps): LoginAccess {
  const loginKeys = createLoginKeys(deps);
  const now = deps.now;

  return {
    readKeyCaller: (publicKey) => {
      const found = loginKeys.readLoginKey(publicKey);

      if (found === null) {
        return null;
      }

      const principal = found.principal;

      return {
        caller: {
          principal,
          ended: readEndSignal(deps.revocations, principal) ?? new AbortController().signal,
        },
        verify: (data, signature, hash) => found.key.verify(data, signature, hash),
      };
    },
    couldReach: (caller, reference, ref) =>
      isImpVisible(
        caller.principal,
        buildNamedAttributes(reference, ref, undefined),
        'exec',
        now(),
      ),
    decideImp: (caller, imp, need) =>
      buildCallerAccess(caller.principal).decideImp(imp, need.scope, now()),
  };
}
