import { formatImpRef } from '@impz/api';
import type { Scope } from '@impz/api';
import type { Caller, PartAccess } from '../../api/types';
import type { Check, HostCheck } from '../../core/write-imp/ask';
import { makeCredentialCheck } from './make-credential-check';
import { pickHiddenRefusal } from './pick-hidden-refusal';

interface CallerCheckDeps {
  readonly readCredential: PartAccess['readCredential'];
  readonly now: () => number;
}

interface Need {
  readonly scope: Scope;
}

export interface CallerChecks {
  // NOT_FOUND for an imp that is out of the caller's sight or hidden by its claim. A move that hides
  // it says so to a caller who may make the call.
  readonly checkImp: (caller: Caller, need: Need) => Check;
  readonly checkHost: (caller: Caller, scope: 'manage') => HostCheck;
}

export function createCallerChecks(deps: CallerCheckDeps): CallerChecks {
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
  };
}
