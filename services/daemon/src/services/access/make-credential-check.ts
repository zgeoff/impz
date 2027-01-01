import type { Scope } from '@impz/api';
import invariant from 'tiny-invariant';
import type { Principal } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Trx } from '../../core/tables/types';
import { buildNotFoundRefusal } from './build-not-found-refusal';
import { decide } from './principal/decide';
import { toAccessRefusal } from './to-access-refusal';
import type { CredentialReads, Target } from './types';

interface CredentialCheckDeps extends CredentialReads {
  readonly principal: Readonly<Principal>;
  readonly scope: Scope;
}

export function makeCredentialCheck(deps: CredentialCheckDeps) {
  return async (trx: Trx, target: Target, reference?: string) => {
    const live = await deps.readCredential(trx, deps.principal, deps.now());

    if (isRefused(live)) {
      return live;
    }

    const current = { principal: live.principal, now: live.nowMs };

    if (target.on === 'imps' || target.on === 'grant') {
      invariant(reference !== undefined, 'Expected an imp reference.');

      const sight = decide({
        ...current,
        scope: 'read',
        target: { on: 'imps', imps: target.imps, becomes: null },
      });

      if (!sight.allowed && sight.reason === 'imp_out_of_scope') {
        return buildNotFoundRefusal('imp', reference);
      }
    }

    return toAccessRefusal(decide({ ...current, scope: deps.scope, target }));
  };
}
