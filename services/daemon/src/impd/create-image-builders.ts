import { systemClock, toSettledResult } from '@zgeoff/std';
import { checkStoredClaim } from '../core/claims/check-stored-claim';
import { toCreateParams } from '../core/create/to-create-params';
import type { RunCreateRequest } from '../core/create/types';
import { isRefused } from '../core/tables/refused';
import type { ClaimToken } from '../core/write-imp/claim';
import { readStoredImp } from '../core/write-imp/read-stored-imp';
import type { ImpDatabase } from '../platform/db/open-database';
import { isImpdError } from '../platform/errors/impd-error';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { StartTimer } from '../platform/process/start-timer';
import { createBuilders } from '../services/images/builders/create-builders';
import type { BuildersDeps } from '../services/images/builders/create-builders';
import type { BuilderInput, Builders } from '../services/images/types';
import { AgentWaitError } from '../vm/agent-client/agent-wait-error';
import { buildImpdLog } from './build-impd-log';

export interface ImageBuildersDeps extends Omit<
  BuildersDeps,
  'clock' | 'createImp' | 'isExecWaitError' | 'log' | 'probeStaleClaim' | 'startTimer'
> {
  readonly db: ImpDatabase;
  readonly creates: {
    readonly runCreate: (request: RunCreateRequest<BuilderInput>) => Promise<unknown>;
  };
  readonly startTimer?: StartTimer;
  readonly clock?: BuildersDeps['clock'];
}

export function createImageBuilders(deps: ImageBuildersDeps): Builders {
  return createBuilders({
    ...deps,
    log: buildImpdLog('image'),
    clock: deps.clock ?? systemClock,
    startTimer:
      deps.startTimer ??
      ((fire, durationMs) => startRealTimer(fire, durationMs, { isUnref: true })),
    createImp: async (builder) => {
      const made = await deps.creates.runCreate({
        params: toCreateParams({ name: builder.name, image: builder.image }),
        principal: null,
        signal: builder.signal,
        readInput: builder.readInput,
      });

      return isRefused(made) ? made : null;
    },
    probeStaleClaim: (id, token, failure) => probeStaleClaim(deps.db, id, token, failure),
    isExecWaitError: (error) => error instanceof AgentWaitError,
  });
}

async function probeStaleClaim(
  db: ImpDatabase,
  id: string,
  token: ClaimToken,
  failure: unknown,
): Promise<boolean> {
  if (isRefused(failure)) {
    return failure.code === 'CLAIM_ENDED' || failure.code === 'CLAIM_CHANGED';
  }

  if (!isImpdError(failure, 'PARKED')) {
    return false;
  }

  const current = await toSettledResult(readStoredImp(db, id));

  return (
    current.status === 'fulfilled' &&
    checkStoredClaim(current.value?.claim, token, 'remove') !== null
  );
}
