import type { Scope } from '@impz/api';
import invariant from 'tiny-invariant';
import type { Principal } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Trx } from '../../core/tables/types';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { decide } from './principal/decide';
import { readLiveCredential } from './read-live-credential';
import type { CredentialReads } from './read-live-credential';
import { toAccessRefusal } from './to-access-refusal';
import type { Target } from './types';

interface CredentialCheckDeps extends CredentialReads {
  readonly principal: Readonly<Principal>;
  readonly scope: Scope;
}

export function makeCredentialCheck(deps: CredentialCheckDeps) {
  return async (trx: Trx, target: Target, reference?: string) => {
    const live = await readLiveCredential(deps, deps.principal, trx);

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
        return buildRefused('NOT_FOUND', buildNotFoundError('imp', reference).message, {
          kind: 'imp',
          name: reference,
        });
      }
    }

    return toAccessRefusal(decide({ ...current, scope: deps.scope, target }));
  };
}
