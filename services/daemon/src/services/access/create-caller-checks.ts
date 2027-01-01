import { formatImpRef } from '@impz/api';
import type { Scope } from '@impz/api';
import type { Caller, Sight } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { Trx } from '../../core/tables/types';
import type { Check, HostCheck } from '../../core/write-imp/ask';
import { buildCallerAccess } from './build-caller-access';
import { makeCredentialCheck } from './make-credential-check';
import { pickHiddenRefusal } from './pick-hidden-refusal';
import { readLiveCredential } from './read-live-credential';
import type { CredentialReads } from './read-live-credential';

interface Need {
  readonly scope: Scope;
}

export interface CallerChecks {
  // NOT_FOUND for an imp that is out of the caller's sight or hidden by its claim. A move that hides
  // it says so to a caller who may make the call.
  readonly checkImp: (caller: Caller, need: Need) => Check;
  readonly checkHost: (caller: Caller, scope: 'manage') => HostCheck;

  // the caller as its credential stands in the transaction, or the refusal of one that has ended
  readonly readCaller: (caller: Caller, trx: Trx) => Promise<Sight | Refused>;
}

export function createCallerChecks(deps: CredentialReads): CallerChecks {
  const buildCheck = (caller: Caller, scope: Scope) =>
    makeCredentialCheck({ ...deps, principal: caller.principal, scope });

  return {
    checkImp: (caller, need) => {
      const check = buildCheck(caller, need.scope);

      return async (trx, imp) => {
        const name = formatImpRef(imp);

        const attributes = {
          id: imp.id,
          name: imp.name,
          project: imp.project,
          owner: imp.owner,
          labels: imp.labels,
        };

        const refused = await check(trx, { on: 'imps', imps: [attributes], becomes: null }, name);

        return imp.claim?.isHidden === true
          ? pickHiddenRefusal(imp.claim, { scope: need.scope, reference: name, refused })
          : refused;
      };
    },
    checkHost: (caller, scope) => {
      const check = buildCheck(caller, scope);

      return (trx) => check(trx, { on: 'host' });
    },
    readCaller: async (caller, trx) => {
      const live = await readLiveCredential(deps, caller.principal, trx);

      if (isRefused(live)) {
        return live;
      }

      const principal = live.principal;

      return {
        caller: { ...caller, principal, access: buildCallerAccess(principal) },
        nowMs: live.nowMs,
      };
    },
  };
}
