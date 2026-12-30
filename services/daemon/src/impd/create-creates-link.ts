import { readOperation } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import { createGrowOperation } from '../core/life/grow/create-grow-operation';
import { createParkedRemovals } from '../core/life/remove/create-parked-removals';
import { createRestartOperation } from '../core/life/restart/create-restart-operation';
import { createRestoreOperation } from '../core/life/restore/create-restore-operation';
import { createStoredStops } from '../core/life/stop/create-stored-stops';
import type { StopPart } from '../core/life/stop/types';
import type { MoveClaims } from '../features/moves/move-claims';
import type { ImpCreateOperations, ImpCreates } from '../imps/imps/create-imp-creates';
import { defineCreateOperation } from '../imps/imps/create-operation';
import type { CreateOperation } from '../imps/imps/create-operation';
import type { Imps } from '../imps/imps/imp-service';
import { readMoveStartClaimKey } from '../platform/db/build-move-start-claim-key';
import { readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { toMoveClaim } from '../platform/db/to-move-claim';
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
  source: Readonly<{ db: ImpDatabase; operationIds: OperationIdSource }>,
  findRunner: CreatesLinkDeps['findRunner'],
  parts: readonly StopPart[],
  capture: Readonly<{
    abandoned: Parameters<typeof createParkedRemovals>[0]['abandonedCaptures'];
    canUndoStage: ImpCreateOperations['canUndoCaptureStage'];
    moveClaims: Pick<MoveClaims, 'buildToken'>;
  }>,
): CreatesLink {
  const deps = { ids: source.operationIds, findRunner };

  const readStopKey = async (id: string, imp: ImpRecord): Promise<string | null | undefined> => {
    const stop = await readOperation(source.db, id);

    if (stop?.kind !== 'imp.stop' || stop.targetId !== imp.id || stop.parentId === null) {
      return undefined;
    }

    const parent = await readOperation(source.db, stop.parentId);

    if (parent?.kind !== 'move-start') {
      return undefined;
    }

    const move = toMoveClaim(imp.claim);

    return parent.targetId === imp.id &&
      move !== null &&
      readMoveStartClaimKey(move.key)?.operationId === stop.parentId
      ? move.key
      : null;
  };

  const holder: {
    creates: ImpCreates | null;
    stop?: Imps['observeStop'];
    guest?: Imps['readStopGuest'];
  } = { creates: null };

  const stops = createStoredStops({
    ...deps,
    parts,
    db: source.db,
    checkMoveStop: async (id, imp, isLegacyMove) => {
      const key = await readStopKey(id, imp);

      return key === undefined ? !isLegacyMove : key !== null;
    },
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

  const grows = createGrowOperation();
  const restores = createRestoreOperation();
  const restarts = createRestartOperation();

  const removals = createParkedRemovals({
    ...deps,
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
        readStopToken: async (kind, id, impId) => {
          const imp = kind === 'imp.stop' ? await readImpById(source.db, impId) : undefined;
          const key = imp === undefined ? undefined : await readStopKey(id, imp);

          return typeof key === 'string' ? capture.moveClaims.buildToken(key) : undefined;
        },
      });

      holder.creates = creates;
      holder.stop = imps.observeStop;
      holder.guest = imps.readStopGuest;

      return creates;
    },
  };
}
