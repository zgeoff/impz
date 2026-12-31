import type { OperationIdSource, OperationRunner } from '@impz/durable';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { defineCreateOperation } from '../core/create/define-create-operation';
import type { CreateOperation } from '../core/create/types';
import { createGrowOperation } from '../core/life/grow/create-grow-operation';
import { createParkedRemovals } from '../core/life/remove/create-parked-removals';
import { createRestartOperation } from '../core/life/restart/create-restart-operation';
import { createRestoreOperation } from '../core/life/restore/create-restore-operation';
import { createStoredStops } from '../core/life/stop/create-stored-stops';
import type { StopPart } from '../core/life/stop/types';
import type { ImpCreateOperations, ImpCreates } from '../imps/imps/create-imp-creates';
import type { Imps } from '../imps/imps/imp-service';
import type { ImpDatabase } from '../platform/db/open-database';
import type { RequireLiveCredential } from '../platform/db/types';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';

interface CreatesLinkDeps {
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

interface CreatesLink {
  readonly stops: ReturnType<typeof createStoredStops>;
  readonly removals: ReturnType<typeof createParkedRemovals>;
  readonly definitions: readonly [
    CreateOperation,
    ReturnType<typeof createStoredStops>['definition'],
    ReturnType<typeof createGrowOperation>['definition'],
    ReturnType<typeof createRestoreOperation>['definition'],
    ReturnType<typeof createRestartOperation>['definition'],
    ReturnType<typeof createParkedRemovals>['definition'],
  ];

  readonly connect: (
    imps: Pick<Imps, 'connectCreates' | 'observeStop' | 'readStopGuest'>,
  ) => ImpCreates;
}

// The steps of a create run in the imp service, which is built from the runner that runs them
export function createCreatesLink(
  source: Readonly<{ db: ImpDatabase; operationIds: OperationIdSource; clock: Clock }>,
  findRunner: CreatesLinkDeps['findRunner'],
  parts: Readonly<{
    impParts: { readonly stop: readonly StopPart[] };
    checks: { readonly requireLiveCredential: RequireLiveCredential };
  }>,
  capture: Readonly<{
    abandoned: Parameters<typeof createParkedRemovals>[0]['abandonedCaptures'];
    canUndoStage: ImpCreateOperations['canUndoCaptureStage'];
  }>,
): CreatesLink {
  const deps = { ids: source.operationIds, findRunner };
  const requireLiveCredential = parts.checks.requireLiveCredential;

  const holder: {
    creates: ImpCreates | null;
    stop?: Imps['observeStop'];
    guest?: Imps['readStopGuest'];
  } = { creates: null };

  const stops = createStoredStops({
    ...deps,
    requireLiveCredential,
    parts: parts.impParts.stop,
    startTimer: source.clock.schedule,
    db: source.db,
    readGuest: (imp, signal) => {
      invariant(holder.guest);

      return holder.guest(imp, signal);
    },
    observeStop: (imp, recovering) => {
      invariant(holder.stop);

      return holder.stop(imp, recovering);
    },
  });

  const definition = defineCreateOperation(() => {
    invariant(holder.creates, 'a create ran before the imp service was built');

    return holder.creates.steps;
  });

  const grows = createGrowOperation({ requireLiveCredential });
  const restores = createRestoreOperation();
  const restarts = createRestartOperation();

  const removals = createParkedRemovals({
    ...deps,
    requireLiveCredential,
    prepareRemoval: stops.prepareRemoval,
    abandonedCaptures: capture.abandoned,
  });

  return {
    stops,
    definitions: [
      definition,
      stops.definition,
      grows.definition,
      restores.definition,
      restarts.definition,
      removals.definition,
    ],
    removals,
    connect: (imps) => {
      const creates = imps.connectCreates({
        ...deps,
        definition,
        grows,
        restores,
        restarts,
        canUndoCaptureStage: capture.canUndoStage,
      });

      holder.creates = creates;
      holder.stop = imps.observeStop;
      holder.guest = imps.readStopGuest;

      return creates;
    },
  };
}
