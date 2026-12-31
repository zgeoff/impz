import type { Scope } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { PartAccess } from '../../api/types';
import { buildRefused } from '../../core/tables/refused';
import type { Trx } from '../../core/tables/types';
import type { Principal } from '../../platform/caller/types';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { decide } from './principal/decide';
import { toAccessRefusal } from './to-access-refusal';
import type { Target } from './types';

interface CredentialCheckDeps {
  readonly principal: Readonly<Principal>;
  readonly scope: Scope;
  readonly readCredential: PartAccess['readCredential'];
  readonly now: () => number;
}

export function makeCredentialCheck(deps: CredentialCheckDeps) {
  return async (trx: Trx, target: Target, reference?: string) => {
    const live = await toSettledResult(deps.readCredential(trx, deps.principal, deps.now()));

    if (live.status === 'rejected') {
      const error: unknown = live.reason;

      if (
        error instanceof ImpdError &&
        (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')
      ) {
        return buildRefused(String(error.code), error.message);
      }

      throw error;
    }

    const current = { principal: live.value.principal, now: live.value.nowMs };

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
