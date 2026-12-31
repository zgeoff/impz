import { formatImpRef } from '@impz/api';
import type { Scope } from '@impz/api';
import type { Caller, PartAccess } from '../../api/types';
import { buildRefused } from '../../core/tables/refused';
import type { Check, HostCheck } from '../../core/write-imp/ask';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { makeCredentialCheck } from './make-credential-check';

interface CallerCheckDeps {
  readonly readCredential: PartAccess['readCredential'];
  readonly now: () => number;
}

interface Need {
  readonly scope: Scope;
}

export interface CallerChecks {
  // NOT_FOUND for an imp that is out of the caller's sight or hidden by its claim
  readonly checkImp: (caller: Caller, need: Need) => Check;
  readonly checkHost: (caller: Caller, scope: 'read' | 'manage') => HostCheck;
}

export function createCallerChecks(deps: CallerCheckDeps): CallerChecks {
  const buildCheck = (caller: Caller, scope: Scope) =>
    makeCredentialCheck({ ...deps, principal: caller.principal, scope });

  return {
    checkImp: (caller, need) => {
      const check = buildCheck(caller, need.scope);

      return (trx, imp) => {
        const name = formatImpRef(imp);

        if (imp.claim?.isHidden === true) {
          const missing = buildNotFoundError('imp', name);

          return Promise.resolve(buildRefused('NOT_FOUND', missing.message, { kind: 'imp', name }));
        }

        const attributes = {
          id: imp.id,
          name: imp.name,
          project: imp.project,
          owner: imp.owner,
          labels: imp.labels,
        };

        return check(trx, { on: 'imps', imps: [attributes], becomes: null }, name);
      };
    },
    checkHost: (caller, scope) => {
      const check = buildCheck(caller, scope);

      return (trx) => check(trx, { on: 'host' });
    },
  };
}
