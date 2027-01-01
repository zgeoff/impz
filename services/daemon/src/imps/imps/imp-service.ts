import type { JsonValue } from '@bufbuild/protobuf';
import type { ServicesList } from '@impz/agent-protocol';
import type { Operation, OperationIdSource, OperationRunner } from '@impz/durable';
import type { TryResult } from '@impz/shared/limits/keyed-mutex';
import invariant from 'tiny-invariant';
import { createNewImps } from '../../core/create/create-new-imps';
import type { NewImps } from '../../core/create/create-new-imps';
import type { CreateOperation, NewImpDeps } from '../../core/create/types';
import type { AgentDial } from '../../core/drivers/vm/types';
import { CREATE_KIND, GROW_KIND, RESTART_KIND, RESTORE_KIND } from '../../core/events/constants';
import type { createGrowOperation } from '../../core/life/grow/create-grow-operation';
import { createResizes } from '../../core/life/grow/create-resizes';
import type { Resizes } from '../../core/life/grow/create-resizes';
import { restoreNetwork } from '../../core/life/leases/restore-network';
import type { LoadCalls } from '../../core/life/load/types';
import { checkLiveness } from '../../core/life/match/check-liveness';
import { createMatching } from '../../core/life/match/create-matching';
import { lookAtRunningVMs } from '../../core/life/match/look-at-running-vms';
import { readOpenWakes } from '../../core/life/match/read-open-wakes';
import type { Matching } from '../../core/life/match/types';
import { createRecovery } from '../../core/life/recovery/create-recovery';
import type { Recovery } from '../../core/life/recovery/create-recovery';
import type { createParkedRemovals } from '../../core/life/remove/create-parked-removals';
import { createRemovals } from '../../core/life/remove/create-removals';
import type { Removals } from '../../core/life/remove/create-removals';
import { REMOVE_KIND } from '../../core/life/remove/read-open-removals';
import type { createRestartOperation } from '../../core/life/restart/create-restart-operation';
import { createRestarts } from '../../core/life/restart/create-restarts';
import type { Restarts } from '../../core/life/restart/create-restarts';
import type { createRestoreOperation } from '../../core/life/restore/create-restore-operation';
import { createRestores } from '../../core/life/restore/create-restores';
import type { Restores } from '../../core/life/restore/create-restores';
import { createShutdownSleeps } from '../../core/life/sleep/create-shutdown-sleeps';
import type { ShutdownSleeps } from '../../core/life/sleep/create-shutdown-sleeps';
import { createSleepAttempts } from '../../core/life/sleep/create-sleep-attempts';
import type { SleepAttempts } from '../../core/life/sleep/create-sleep-attempts';
import { createStops } from '../../core/life/stop/create-stops';
import type { Stops } from '../../core/life/stop/create-stops';
import type { StoredStops } from '../../core/life/stop/create-stored-stops';
import { prepareRestart } from '../../core/life/stop/prepare-restart';
import { readStopGuest } from '../../core/life/stop/read-stop-guest';
import type {
  MoveOmission,
  ReadSnapshotMetadata,
  StopNotice,
  StopPart,
} from '../../core/life/stop/types';
import type { BootTemplates } from '../../core/life/templates/boot-templates';
import type { WakeDependencies } from '../../core/life/vms/types';
import { isRefused } from '../../core/tables/refused';
import { createImpTurns } from '../../core/turns/create-imp-turns';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import type { HeldRecord } from '../../core/turns/types';
import type { VMUsageReader } from '../../core/usage/create-vm-usage';
import { createGuestOpener } from '../../core/uses/create-guest-opener';
import type { OpenImpGuest } from '../../core/uses/create-guest-opener';
import type { UseTracker } from '../../core/uses/create-use-tracker';
import { dialImpAgent } from '../../core/uses/dial-imp-agent';
import type { Claim, ClaimToken } from '../../core/write-imp/claim';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpClaimColumns } from '../../platform/db/to-imp-claim';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import type { MemoryWarm } from '../../vm/runtime';
import { readBootStatus } from './boot-status';
import type { BootStatus } from './boot-status';
import { createWakeDependencies } from './create-wake-dependencies';
import { createImpCommands } from './imp-commands';
import type { ImpCommands } from './imp-commands';
import { createImpContext } from './imp-context';
import type { ImpVms, ImpServiceDeps as ServiceDeps } from './imp-context';
import { createImpVmOps } from './imp-vm-ops';
import type { ImpVmOps } from './imp-vm-ops';

export interface ImpWork {
  readonly definition: CreateOperation;
  readonly grows: ReturnType<typeof createGrowOperation>;
  readonly restarts: ReturnType<typeof createRestartOperation>;
  readonly restores: ReturnType<typeof createRestoreOperation>;
  readonly removals: ReturnType<typeof createParkedRemovals>;
  readonly canUndoCaptureStage: (operation: Operation | null) => boolean;
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

export interface ImpServiceDeps extends ServiceDeps {
  readonly encodeClaim: (claim: Claim) => ImpClaimColumns;
  readonly readClaimToken: (imp: ImpRecord) => ClaimToken | undefined;
  readonly impParts: {
    readonly stop: readonly StopPart[];
  };
  readonly storedStops: StoredStops;
  readonly work: ImpWork;
  readonly writeImageUse: NewImpDeps['writeImageUse'];
}

interface CallerTurn {
  readonly signal?: AbortSignal;
  readonly token?: ClaimToken;
  readonly startsGuest?: boolean;
}

interface MoveTurn {
  readonly token?: ClaimToken;
  readonly removal?: 'internal';
}

interface ImpCheckpointHooks {
  readonly withImp: <T>(
    name: ImpTarget,
    action: (imp: HeldRecord) => Promise<T>,
    options?: CallerTurn,
  ) => Promise<T>;

  readonly withImpId: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
    options?: MoveTurn,
  ) => Promise<T>;

  readonly tryWithImp: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
  ) => Promise<TryResult<T>>;

  readonly haltImp: StoredStops['stop'];
  readonly readMoveOmissions: (id: string) => Promise<readonly MoveOmission[]>;
  readonly requireMovable: (id: string) => Promise<void>;

  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;

  readonly pausedGuests: ImpVmOps['pausedGuests'];
  readonly dialImp: (imp: Pick<ImpRecord, 'name' | 'vmId'>) => AgentDial;
  readonly creates: NewImps;
}

interface ImpRuntime extends Omit<SleepAttempts, 'sleepForShutdown'>, ShutdownSleeps {
  readonly openGuest: OpenImpGuest;
  readonly observeGuest: ImpTurns['observeActivity'];

  // impd restarts in place on SIGHUP and leaves VMs running, so a wake or boot
  // under way must finish first, or its Firecracker has no record.
  readonly waitForLifecycle: ImpTurns['waitForAll'];

  readonly isImpBusy: (id: string) => boolean;
  readonly findParked: ImpTurns['findParked'];
  readonly readParked: ImpTurns['readParked'];
  readonly countTurnQueue: ImpTurns['countQueued'];
  readonly tryWhileRunning: ImpTurns['tryWhileRunning'];
  readonly tracker: UseTracker;
  readonly bootTemplates: BootTemplates | null;
  readonly memoryWarm: MemoryWarm | null;
}

export type ImpService = ImpCommands &
  Stops &
  Pick<Removals, 'destroyImp' | 'destroyImpId'> &
  Pick<Resizes, 'resizeDisk'> & {
    readonly countSessions: (imp: ImpRecord) => Promise<number | undefined>;
    readonly readBootStatus: (imp: Pick<ImpRecord, 'id' | 'state'>) => Promise<BootStatus>;

    readonly guestNetwork: ImpVms['guestNetwork'];

    readonly isUnmergeable: (id: string) => boolean;

    readonly events: ImpEventLog;

    readonly lookAtVMs: () => Promise<void>;
    readonly readUsage: VMUsageReader['readUsage'];
    readonly readCPUMs: VMUsageReader['readCPUMs'];
    readonly readMemory: VMUsageReader['readMemory'];

    // the memory that impd plugged into the imp's VM; undefined for an imp that it gave none
    readonly readPluggedMib: (id: string) => number | undefined;
    readonly readCpuHost: () => { readonly hostCpus: number; readonly limitsEnforced: boolean };

    readonly readRebootReason: () => string | null;

    // what the steps of a start, a sleep and a capture ask of impd, which the core's loads and the
    // VM runtime take when they are built
    readonly wakeDependencies: LoadCalls & WakeDependencies;
  };

export type Imps = ImpService &
  ImpRuntime &
  Matching &
  Recovery &
  Pick<Restarts, 'startRestart'> &
  Pick<Restores, 'startRestore'> &
  ImpCheckpointHooks & {
    // with namespaces on, gives every imp its lease and every lease its devices, before any
    // operation resumes; with them off, only checks that no lease holds a namespace
    readonly restoreNetwork: () => Promise<void>;
    readonly probeAgent: ImpVms['vms']['probeAgent'];
    readonly readStopGuest: (imp: ImpRecord, signal: AbortSignal) => Promise<StopNotice['guest']>;
    readonly readSleptServices: (imp: Pick<ImpRecord, 'id'>) => Promise<ServicesList | undefined>;
    readonly observeStop: ImpVmOps['observeStop'];
  };

export function createImpService(deps: ImpServiceDeps): Imps {
  const context = createImpContext(deps);
  const turns = createImpTurns(context, (imp) => checkLiveness(context, imp));
  const parts = deps.impParts.stop;

  const readSnapshotMetadata: ReadSnapshotMetadata = async (dial) => {
    const contributions = await Promise.all(
      parts.flatMap((part) =>
        part.readSnapshotMetadata === undefined ? [] : [part.readSnapshotMetadata(dial)],
      ),
    );

    const entries = new Map<string, JsonValue>();

    for (const contribution of contributions) {
      for (const [name, value] of Object.entries(contribution)) {
        invariant(!entries.has(name), `Duplicate snapshot metadata field: ${name}`);

        entries.set(name, value);
      }
    }

    return Object.fromEntries(entries);
  };

  const ops = createImpVmOps(context, deps.storedStops, readSnapshotMetadata);
  const countSessions = deps.countSessions ?? (() => Promise.resolve(undefined));
  const events = context.db.log;
  const removals = createRemovals({ ...context, turns, stored: deps.work.removals });
  const stops = createStops({ ...context, turns, storedStops: deps.storedStops });
  const resizes = createResizes({ ...context, ...deps.work, turns });

  const creates = createNewImps({
    ...context,
    ...deps.work,
    turns,
    encodeClaim: deps.encodeClaim,
    writeImageUse: deps.writeImageUse,
    bootImp: ops.startNewImp,
    updateState: ops.updateState,
  });

  const rebootDeps = {
    ...context,
    ...deps.work,
    ops,
    prepareRestart: (imp: HeldRecord) => prepareRestart(imp, parts, context.clock.schedule),
  };

  const restarts = createRestarts(rebootDeps);
  const restores = createRestores(rebootDeps);

  const recovery = createRecovery({
    ...context,
    ...deps.work,
    turns,
    readClaimToken: deps.readClaimToken,
    pausedGuests: ops.pausedGuests,
    updateState: ops.updateState,
    resume: new Map([
      [GROW_KIND, resizes.resumeGrow],
      [REMOVE_KIND, removals.resumeRemoval],
      [RESTART_KIND, restarts.resumeRestart],
      [RESTORE_KIND, restores.resumeRestore],
      [CREATE_KIND, creates.resumeCreate],
    ]),
  });

  const commands = createImpCommands({ context, turns, ops });
  const matching = createMatching({ ...context, ...turns, ...ops.matchCalls });

  const attempts = createSleepAttempts({
    db: context.db,
    now: context.now,
    tryWithImp: turns.tryWithImp,
    countUses: (id) => context.tracker.count(id),
    sleepImp: ops.sleepImpVm,
  });

  const shutdown = createShutdownSleeps({
    db: context.db,
    admission: context.admission,
    turns,
    sleepForShutdown: attempts.sleepForShutdown,
    stopVMStarts: ops.stopVmStarts,
  });

  return {
    ...commands,
    stopImp: stops.stopImp,
    destroyImp: removals.destroyImp,
    destroyImpId: removals.destroyImpId,
    resizeDisk: resizes.resizeDisk,
    ...shutdown,
    ...matching,
    openGuest: createGuestOpener({ ...context, turns, startImp: ops.requireRunningImp }),
    observeGuest: turns.observeActivity,
    trySleep: attempts.trySleep,
    isWaitingForYoungGuest: attempts.isWaitingForYoungGuest,
    readDiskFullError: attempts.readDiskFullError,
    waitForLifecycle: turns.waitForAll,
    isImpBusy: (id) =>
      matching.isWaitingForRAM(id) || turns.isTaken(id) || turns.findParked(id) !== null,
    findParked: turns.findParked,
    readParked: turns.readParked,
    countTurnQueue: turns.countQueued,
    tryWhileRunning: turns.tryWhileRunning,
    tracker: context.tracker,
    bootTemplates: context.templates,
    memoryWarm: context.memoryWarm,
    restoreNetwork: () => restoreNetwork({ ...context, readOpenWakes }),
    readSleptServices: async (imp) => {
      const meta = await context.sleepMemory.readMeta(imp.id);

      return meta?.services;
    },
    countSessions,
    readBootStatus: async (imp) => {
      const meta = imp.state === 'sleeping' ? await context.sleepMemory.readMeta(imp.id) : null;

      return readBootStatus(imp, context.findPaths(imp.id), context.identity, meta);
    },
    guestNetwork: context.guestNetwork,
    isUnmergeable: (id) => context.mergeFlags.isLost(id),
    withImp: turns.withImp,
    withImpId: turns.withImpId,
    tryWithImp: (id, action) => turns.tryWithImp(id, action),
    haltImp: ops.stopImpVm,
    observeStop: ops.observeStop,
    readStopGuest: (imp, signal) => readStopGuest(context.vms, imp, signal),
    readMoveOmissions: async (id) => {
      const reports = await Promise.all(
        parts.map((part) => part.readMoveOmission?.(id) ?? Promise.resolve(null)),
      );

      return reports.filter((report) => report !== null);
    },
    requireMovable: async (id) => {
      for (const part of parts) {
        const refused = await part.checkMovable?.(id);

        if (isRefused(refused)) {
          throw new ImpdError(refused.code, { message: refused.message, data: refused.data });
        }
      }
    },
    requireRunningImp: ops.requireRunningImp,
    pausedGuests: ops.pausedGuests,
    dialImp: (imp) => dialImpAgent(context.vms, imp),
    creates,
    events,
    lookAtVMs: () => lookAtRunningVMs(context),
    readUsage: context.usage.readUsage,
    readCPUMs: context.usage.readCPUMs,
    readMemory: context.usage.readMemory,
    readPluggedMib: context.pluggedSizes.read,
    readCpuHost: () => ({
      hostCpus: context.host.hostCpus,
      limitsEnforced: context.host.cgroups?.isEnforced ?? false,
    }),
    readRebootReason: () => (context.kernelOops.isOopsed() ? 'a kernel oops' : null),
    wakeDependencies: createWakeDependencies(context),
    probeAgent: context.vms.probeAgent,
    startRestart: restarts.startRestart,
    startRestore: restores.startRestore,
    resumeOpenWork: recovery.resumeOpenWork,
    retryParked: recovery.retryParked,
  };
}
