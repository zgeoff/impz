import { callerContract, procedureOwners, publicParts } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type { Refused } from '../core/tables/refused';
import type { Access } from '../services/access/types';
import { createImplementer } from './create-implementer';
import { createProcedureRegistry } from './create-procedure-registry';
import type { LiveCredential, PartAccess } from './types';

export interface RouterDeps {
  readonly apiParts: PartAccess;
  readonly access: Access;

  // the error as the caller may read it, such as without the imps that it can't see
  readonly toCallerError: (error: unknown, viewer: LiveCredential) => unknown;

  // the same for a refusal that a part returns
  readonly showRefusal: (refused: Refused, viewer: LiveCredential) => Refused;

  readonly clock: Pick<Clock, 'now' | 'schedule'>;
  readonly now: () => number;
}

export function createRouter(deps: RouterDeps, logFailure: (failure: unknown) => void) {
  const parts = deps.apiParts.parts;

  const registry = createProcedureRegistry(
    publicParts,
    parts,
    procedureOwners,
    deps.apiParts.selection,
  );

  const viewer = parts.find((part) => part.showImp !== undefined);

  return createImplementer(registry, callerContract, {
    deps: { ...deps, logFailure },
    showImp: viewer?.showImp,
  });
}
