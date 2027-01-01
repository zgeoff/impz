import type {
  JsonValue,
  Operation,
  OperationDefinition,
  OperationIdSource,
  OperationRunner,
} from '@impz/durable';
import type { Clock } from '@zgeoff/std';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import type { MemoryCapture } from './capture/create-memory-capture';
import { createHostMemory } from './create-host-memory';
import type { HostMemory, MemoryReadings, MemorySettings } from './create-host-memory';
import type { NewImps } from './create/create-new-imps';
import { createBeginner } from './events/create-beginner';
import type { Beginner } from './events/create-beginner';
import { createImpdOperations } from './events/create-impd-operations';
import { createArtifactOperation } from './files/artifacts/create-artifact-operation';
import { createArtifactSealer } from './files/artifacts/create-artifact-sealer';
import type { ArtifactSealer } from './files/artifacts/create-artifact-sealer';
import { createArtifactService } from './files/artifacts/create-artifact-service';
import type { ArtifactService } from './files/artifacts/types';
import { buildDeferredAdmission } from './host-memory/build-deferred-admission';
import { createPluggedSizes } from './host-memory/elastic/plugged-sizes';
import { createSwapActivity } from './host-memory/elastic/swap-activity';
import { collectParkedWork } from './life/collect-parked-work';
import { createLife } from './life/create-life';
import type { Imps, LifeDeps } from './life/create-life';
import { createLifeContext } from './life/create-life-context';
import type { LifeContextDeps, LifeDrivers, LifeSettings } from './life/create-life-context';
import { createLifeOperations } from './life/create-life-operations';
import type { MemoryLoads } from './life/load/types';
import type { createParkedRemovals } from './life/remove/create-parked-removals';
import type { Boots } from './life/start/types';
import type { BootTemplateDeps, BootTemplates } from './life/templates/boot-templates';
import { makeCallerRunner } from './make-caller-runner';

type Definition = OperationDefinition<JsonValue, ImpTransaction>;

export interface CoreDrivers extends LifeDrivers {
  readonly readings: MemoryReadings;

  // null on a host that can't boot from a template
  readonly createTemplates: (
    parts: Pick<BootTemplateDeps, 'admission' | 'artifacts'>,
  ) => BootTemplates | null;

  // writes the root filesystem of an image's tar into a folder
  readonly writeImageTree: Parameters<typeof createArtifactOperation>[0]['writeTree'];

  // writes a folder to the disk part of some files
  readonly writeDiskFiles: Parameters<typeof createArtifactOperation>[0]['writeFiles'];
}

// What the parts of impd bring to an imp's life
interface CoreParts
  extends
    Pick<
      LifeContextDeps,
      'diskBudget' | 'egress' | 'inners' | 'readLegacySessions' | 'requireCheck' | 'startHooks'
    >,
    Pick<
      LifeDeps,
      | 'countSessions'
      | 'encodeClaim'
      | 'readClaimToken'
      | 'readImage'
      | 'stopParts'
      | 'writeImageUse'
    > {
  readonly capture: {
    readonly definitions: readonly Definition[];
    readonly abandoned: Parameters<typeof createParkedRemovals>[0]['abandonedCaptures'];
    readonly canUndoStage: (operation: Operation | null) => boolean;
  };

  // the operations of the features, which the one runner runs
  readonly definitions: readonly Definition[];
}

interface CoreDeps {
  readonly db: LifeContextDeps['db'];
  readonly clock: Clock;
  readonly sleep: LifeContextDeps['sleep'];
  readonly sleepTiming: LifeContextDeps['sleepTiming'];
  readonly operationIds: OperationIdSource;
  readonly background: Parameters<typeof createHostMemory>[0]['background'];
  readonly stopping: AbortSignal;
  readonly settings: LifeSettings & MemorySettings;
  readonly slotPlan: LifeContextDeps['slotPlan'];
  readonly drivers: CoreDrivers;
  readonly parts: CoreParts;

  // the keys whose files are in place before their row, which a sweep reads as live names
  readonly publishingKeys: Set<string>;

  // wakes the seal reconciler, which starts after the core
  readonly triggerSeal: () => void;
}

export interface Core extends HostMemory {
  readonly imps: Imps;
  readonly creates: NewImps;
  readonly boots: Boots;
  readonly loads: MemoryLoads;
  readonly memoryCapture: MemoryCapture;

  // the runner of every operation
  readonly operations: OperationRunner<ImpTransaction>;

  // the work on an imp that a caller asked for
  readonly beginner: Beginner;
  readonly artifacts: ArtifactService;
  readonly artifactSealer: ArtifactSealer;
}

// Runs every imp's life, from the host's drivers and what the parts of impd bring to it
export function createCore(deps: Readonly<CoreDeps>): Core {
  const db = deps.db;
  const now = deps.clock.now;
  const settings = deps.settings;
  const parts = deps.parts;
  const { readings, createTemplates, writeImageTree, writeDiskFiles, ...drivers } = deps.drivers;
  const storage = drivers.storage;

  // the steps of the operations queue others, and the runner is built from all of them
  const findRunner = (): OperationRunner<ImpTransaction> => operations;

  const artifactCreate = createArtifactOperation({
    db,
    storage,
    writeTree: writeImageTree,
    writeFiles: writeDiskFiles,
    now,
  });

  const artifactSealer = createArtifactSealer({ db, storage, now, run: drivers.runCommand });

  const artifacts = createArtifactService({
    db,
    storage,
    now,
    publishingKeys: deps.publishingKeys,
    findRunner,
    createOperation: artifactCreate.definition,
    markLive: artifactCreate.markLive,
    forgetLive: artifactCreate.forgetLive,
    takeRefusal: artifactCreate.takeRefusal,
    takeFailure: artifactCreate.takeFailure,
    sealer: artifactSealer,
    triggerSeal: deps.triggerSeal,
  });

  const deferred = buildDeferredAdmission();
  const pluggedSizes = createPluggedSizes();
  const swapActivity = createSwapActivity(settings.memoryShrinkAfterMs);

  const context = createLifeContext({
    ...drivers,
    config: settings,
    db,
    clock: deps.clock,
    sleep: deps.sleep,
    sleepTiming: deps.sleepTiming,
    slotPlan: deps.slotPlan,
    requireCheck: parts.requireCheck,
    readLegacySessions: parts.readLegacySessions,
    inners: parts.inners,
    startHooks: parts.startHooks,
    artifacts,
    admission: deferred.admission,
    diskBudget: parts.diskBudget,
    egress: parts.egress,
    pluggedSizes,
    swapActivity,
  });

  const life = createLifeOperations({
    context,
    admission: deferred.admission,
    ids: deps.operationIds,
    stopParts: parts.stopParts,
    abandonedCaptures: parts.capture.abandoned,
    findRunner,
    findCreateSteps: () => imps.creates.steps,
  });

  const beginner = createBeginner(now);

  const operations = makeCallerRunner(
    createImpdOperations({
      db,
      now,
      pause: deps.clock.sleep,
      ids: deps.operationIds,
      stopping: deps.stopping,
      definitions: [
        ...life.definitions,
        artifactCreate.definition,
        ...parts.capture.definitions,
        ...parts.definitions,
      ],
    }),
    beginner,
  );

  const fileKinds = [artifactCreate.definition.kind];

  const imps: Imps = createLife({
    ...context,
    ...life,
    ids: deps.operationIds,
    findRunner,
    listParked: () => collectParkedWork(operations.listParked(), fileKinds),
    isCut: operations.isTargetCut,
    templates: createTemplates({ artifacts, admission: deferred.admission }),
    readImage: parts.readImage,
    stopParts: parts.stopParts,
    canUndoCaptureStage: parts.capture.canUndoStage,
    countSessions: parts.countSessions,
    encodeClaim: parts.encodeClaim,
    readClaimToken: parts.readClaimToken,
    writeImageUse: parts.writeImageUse,
  });

  const hostMemory = createHostMemory({
    db,
    settings,
    host: drivers.host,
    vms: drivers.vms,
    readings,
    imps,
    deferred,
    pluggedSizes,
    swapActivity,
    beginner,
    background: deps.background,
    now,
    monotonicNow: deps.sleepTiming.now,
    wait: deps.clock.sleep,
  });

  return {
    ...hostMemory,
    imps,
    creates: imps.creates,
    boots: life.boots,
    loads: life.loads,
    memoryCapture: life.memoryCapture,
    operations,
    beginner,
    artifacts,
    artifactSealer,
  };
}
