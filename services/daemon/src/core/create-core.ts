import type {
  JsonValue,
  OperationDefinition,
  OperationIdSource,
  OperationRunner,
} from '@impz/durable';
import type { Clock } from '@zgeoff/std';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import { createCaptures } from './create-captures';
import type { CaptureDeps, Captures } from './create-captures';
import { createCoreReconcilers } from './create-core-reconcilers';
import type { CoreReconcilers } from './create-core-reconcilers';
import { createHostMemory } from './create-host-memory';
import type { HostMemory, MemoryReadings, MemorySettings } from './create-host-memory';
import type { ImpActivity } from './create-imp-activity';
import type { NewImps } from './create/create-new-imps';
import { createBeginner } from './events/create-beginner';
import type { Beginner } from './events/create-beginner';
import { createImpdOperations } from './events/create-impd-operations';
import { createArtifactOperation } from './files/artifacts/create-artifact-operation';
import { createArtifactRetention } from './files/artifacts/create-artifact-retention';
import { createArtifactSealer } from './files/artifacts/create-artifact-sealer';
import { createArtifactService } from './files/artifacts/create-artifact-service';
import type { ArtifactService } from './files/artifacts/types';
import { createStorageGc } from './files/create-storage-gc';
import type { StorageGcService } from './files/create-storage-gc';
import { trimImpLogs } from './files/trim-imp-logs';
import { buildDeferredAdmission } from './host-memory/build-deferred-admission';
import { createPluggedSizes } from './host-memory/elastic/plugged-sizes';
import { createSwapActivity } from './host-memory/elastic/swap-activity';
import { ENFORCE_INTERVAL_MS } from './host-memory/ram-governor';
import { collectParkedWork } from './life/collect-parked-work';
import { createLife } from './life/create-life';
import type { Imps, LifeDeps } from './life/create-life';
import { createLifeContext } from './life/create-life-context';
import type { LifeContextDeps, LifeDrivers, LifeSettings } from './life/create-life-context';
import { createLifeOperations } from './life/create-life-operations';
import type { LifeParts } from './life/create-life-parts';
import type { MemoryLoads } from './life/load/types';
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

// What the parts of impd bring to an imp's life before they are made
interface CoreParts
  extends
    Pick<LifeContextDeps, 'diskBudget' | 'requireCheck'>,
    Pick<LifeDeps, 'encodeClaim' | 'readClaimToken' | 'readImage' | 'writeImageUse'> {
  // the store that a capture saves its files in, and who hears of each checkpoint
  readonly captures: Pick<CaptureDeps, 'files' | 'transactions' | 'onPublished' | 'freezer'>;

  // the operations of the features, which the one runner runs
  readonly definitions: readonly Definition[];

  // where the other parts join, which the network driver asks too
  readonly life: LifeParts;
  readonly secretFiles: NonNullable<Parameters<typeof createStorageGc>[0]['secretFiles']>;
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

  // the turns and the open uses that the tables read
  readonly activity: Pick<ImpActivity, 'turns' | 'tracker'>;

  // the keys whose files are in place before their row, which a sweep reads as live names
  readonly publishingKeys: Set<string>;
  readonly startReconcilerTimer: StartTimer;
}

interface CoreLoop {
  readonly name: string;
  readonly everyMs: number;
  readonly run: () => Promise<void>;
}

export interface Core extends HostMemory {
  readonly imps: Imps;
  readonly creates: NewImps;
  readonly boots: Boots;
  readonly loads: MemoryLoads;
  readonly captures: Captures;

  // takes what the parts do in an imp's life, once, before any imp starts or stops
  readonly join: LifeParts['join'];

  // the runner of every operation
  readonly operations: OperationRunner<ImpTransaction>;

  // the work on an imp that a caller asked for
  readonly beginner: Beginner;
  readonly artifacts: ArtifactService;
  readonly reconcilers: CoreReconcilers;
  readonly gc: StorageGcService;

  // removes the files that nothing holds any more, and returns when the pass has ended
  readonly runRetention: () => Promise<void>;
  readonly loops: readonly CoreLoop[];
}

// Runs every imp's life, from the host's drivers and what the parts of impd bring to it
export function createCore(deps: Readonly<CoreDeps>): Core {
  const db = deps.db;
  const now = deps.clock.now;
  const settings = deps.settings;
  const parts = deps.parts;
  const joined = parts.life;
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
    triggerSeal: () => {
      reconcilers.triggerSeal();
    },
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
    readLegacySessions: joined.readLegacySessions,
    inners: joined.inners,
    startHooks: joined.startHooks,
    artifacts,
    admission: deferred.admission,
    diskBudget: parts.diskBudget,
    egress: joined.egress,
    pluggedSizes,
    swapActivity,
    tracker: deps.activity.tracker,
  });

  const captures = createCaptures({
    ...parts.captures,
    db,
    storage,
    findRunner,
    findMemory: () => life.memoryCapture,
  });

  const life = createLifeOperations({
    context,
    admission: deferred.admission,
    ids: deps.operationIds,
    readStopParts: joined.readStopParts,
    abandonedCaptures: captures.abandoned,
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
        captures.definition,
        ...parts.definitions,
      ],
    }),
    beginner,
  );

  const fileKinds = [artifactCreate.definition.kind];

  const imps: Imps = createLife({
    ...context,
    ...life,
    turns: deps.activity.turns,
    ids: deps.operationIds,
    findRunner,
    listParked: () => collectParkedWork(operations.listParked(), fileKinds),
    isCut: operations.isTargetCut,
    templates: createTemplates({ artifacts, admission: deferred.admission }),
    readImage: parts.readImage,
    readStopParts: joined.readStopParts,
    canUndoCaptureStage: captures.canUndoStage,
    countSessions: joined.countSessions,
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

  const retention = createArtifactRetention({ db, storage });

  const reconcilers = createCoreReconcilers({
    db,
    now,
    retryParked: imps.retryParked,
    network: imps.guestNetwork,
    operations,
    retention,
    artifactSealer,
    startTimer: deps.startReconcilerTimer,
  });

  const gc = createStorageGc({
    db,
    storage,
    publishingKeys: deps.publishingKeys,
    secretFiles: parts.secretFiles,
  });

  return {
    ...hostMemory,
    imps,
    creates: imps.creates,
    boots: life.boots,
    loads: life.loads,
    captures: captures.createCalls(imps, parts.diskBudget),
    join: joined.join,
    operations,
    beginner,
    artifacts,
    reconcilers,
    gc,
    runRetention: async () => {
      await retention.reconcile({
        signal: new AbortController().signal,
        log: getImpdLogger('events'),
        startOperation: operations.start,
      });
    },
    loops: [
      {
        name: 'governor',
        everyMs: ENFORCE_INTERVAL_MS,
        run: async () => {
          await hostMemory.governor.enforce();
          await imps.retryPausedVMs();
        },
      },
      { name: 'vm-looks', everyMs: 5000, run: imps.lookAtVMs },
      { name: 'memory', everyMs: 500, run: hostMemory.memory.runTick },
      { name: 'vm-logs', everyMs: 10_000, run: () => trimImpLogs({ db, storage }) },
      { name: 'gc', everyMs: 3_600_000, run: gc.runScheduled },
    ],
  };
}
