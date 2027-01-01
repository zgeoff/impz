import { callerContract, procedureOwners, publicParts } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { createProcedureRegistry } from '../api/create-procedure-registry';
import type { PartAccess } from '../api/types';
import type { Access } from '../services/access/types';
import { createImplementer } from './create-implementer';

export interface RouterDeps {
  readonly apiParts: PartAccess;
  readonly access: Access;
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
