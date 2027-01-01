import type { ServicesList } from '@impz/agent-protocol';
import type { Operation, OperationIdSource, OperationRunner } from '@impz/durable';
import type { TryResult } from '@impz/shared/limits/keyed-mutex';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { ImpClaimColumns } from '../../platform/db/to-imp-claim';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import type { MemoryWarm } from '../../vm/runtime';
import { createNewImps } from '../create/create-new-imps';
import type { NewImps } from '../create/create-new-imps';
import { requireFreeName } from '../create/require-free-name';
import type { NewImpDeps } from '../create/types';
import type { AgentDial, VmDriver } from '../drivers/vm/types';
import { CREATE_KIND, GROW_KIND, RESTART_KIND, RESTORE_KIND } from '../events/constants';
import { isRefused } from '../tables/refused';
import { createImpTurns } from '../turns/create-imp-turns';
import type { ImpTurns } from '../turns/create-imp-turns';
import type { Turns } from '../turns/create-turns';
import type { HeldRecord } from '../turns/types';
import type { VMUsageReader } from '../usage/create-vm-usage';
import { createGuestOpener } from '../uses/create-guest-opener';
import type { OpenImpGuest } from '../uses/create-guest-opener';
import type { UseTracker } from '../uses/create-use-tracker';
import { dialImpAgent } from '../uses/dial-imp-agent';
import type { Claim, ClaimToken } from '../write-imp/claim';
import { createImpReads } from '../write-imp/create-imp-reads';
import type { ImpReads } from '../write-imp/create-imp-reads';
import { updateImp } from '../write-imp/update-imp';
import type { ImpUpdate, UpdatedImp } from '../write-imp/update-imp';
import { readBootStatus } from './boot/read-boot-status';
import type { BootStatus } from './boot/read-boot-status';
import { createImpCommands } from './create-imp-commands';
import type { ImpCommands } from './create-imp-commands';
import { createImpVmOps } from './create-imp-vm-ops';
import type { ImpVmOps, ImpVmOpsDeps } from './create-imp-vm-ops';
import type { LifeOperations } from './create-life-operations';
import { createResizes } from './grow/create-resizes';
import type { Resizes } from './grow/create-resizes';
import type { SlotLeases } from './leases/create-slot-leases';
import { restoreNetwork } from './leases/restore-network';
import { checkLiveness } from './match/check-liveness';
import { createMatching } from './match/create-matching';
import { lookAtRunningVMs } from './match/look-at-running-vms';
import { readOpenWakes } from './match/read-open-wakes';
import type { Matching } from './match/types';
import { createRecovery } from './recovery/create-recovery';
import type { Recovery } from './recovery/create-recovery';
import { createRemovals } from './remove/create-removals';
import type { Removals } from './remove/create-removals';
import { REMOVE_KIND } from './remove/read-open-removals';
import { createRestarts } from './restart/create-restarts';
import type { Restarts } from './restart/create-restarts';
import { createRestores } from './restore/create-restores';
import type { Restores } from './restore/create-restores';
import { createShutdownSleeps } from './sleep/create-shutdown-sleeps';
import type { ShutdownSleeps } from './sleep/create-shutdown-sleeps';
import { createSleepAttempts } from './sleep/create-sleep-attempts';
import type { SleepAttempts } from './sleep/create-sleep-attempts';
import { createStops } from './stop/create-stops';
import type { Stops } from './stop/create-stops';
import type { StoredStops } from './stop/create-stored-stops';
import { prepareRestart } from './stop/prepare-restart';
import { readPartMetadata } from './stop/read-part-metadata';
import { readStopGuest } from './stop/read-stop-guest';
import type { MoveOmission, StopNotice, StopPart } from './stop/types';
import type { BootTemplates } from './templates/boot-templates';

export interface LifeDeps extends Omit<ImpVmOpsDeps, 'readPartMetadata'>, LifeOperations {
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly turns: Turns;
  readonly readStopParts: () => readonly StopPart[];
  readonly canUndoCaptureStage: (operation: Operation | null) => boolean;

  // whether a stop of impd left work on this imp open
  readonly isCut: (id: string) => boolean;
  readonly countSessions: (imp: ImpRecord) => Promise<number | undefined>;
  readonly encodeClaim: (claim: Claim) => ImpClaimColumns;
  readonly readClaimToken: (imp: ImpRecord) => ClaimToken | undefined;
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

// The imp's turn, for the work that another part of impd does on an imp
interface ImpWork {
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

  readonly tryWhileRunning: ImpTurns['tryWhileRunning'];
  readonly isImpBusy: (id: string) => boolean;
  readonly findParked: ImpTurns['findParked'];
  readonly readParked: ImpTurns['readParked'];
  readonly countTurnQueue: ImpTurns['countQueued'];

  // impd restarts in place on SIGHUP and leaves VMs running, so a wake or boot
  // under way must finish first, or its Firecracker has no record.
  readonly waitForLifecycle: ImpTurns['waitForAll'];

  readonly requireRunningImp: ImpVmOps['requireRunningImp'];
  readonly haltImp: StoredStops['stop'];
  readonly observeStop: ImpVmOps['observeStop'];
  readonly readStopGuest: (imp: ImpRecord, signal: AbortSignal) => Promise<StopNotice['guest']>;
  readonly pausedGuests: ImpVmOps['pausedGuests'];
  readonly readMoveOmissions: (id: string) => Promise<readonly MoveOmission[]>;
  readonly requireMovable: (id: string) => Promise<void>;
  readonly creates: NewImps;
}

// The guest and the VM of an imp, for the parts that read or reach them
interface ImpGuests {
  readonly openGuest: OpenImpGuest;
  readonly observeGuest: ImpTurns['observeActivity'];
  readonly dialImp: (imp: Pick<ImpRecord, 'name' | 'vmId'>) => AgentDial;
  readonly probeAgent: VmDriver['probeAgent'];
  readonly tracker: UseTracker;
  readonly countSessions: (imp: ImpRecord) => Promise<number | undefined>;
  readonly readSleptServices: (imp: Pick<ImpRecord, 'id'>) => Promise<ServicesList | undefined>;
  readonly readBootStatus: (imp: Pick<ImpRecord, 'id' | 'state'>) => Promise<BootStatus>;
  readonly lookAtVMs: () => Promise<void>;
  readonly readUsage: VMUsageReader['readUsage'];
  readonly readCPUMs: VMUsageReader['readCPUMs'];
  readonly readMemory: VMUsageReader['readMemory'];

  // the memory that impd plugged into the imp's VM; undefined for an imp that it gave none
  readonly readPluggedMib: (id: string) => number | undefined;
  readonly isUnmergeable: (id: string) => boolean;
}

// What impd keeps for every imp on the host
interface ImpHostParts {
  readonly events: ImpEventLog;
  readonly guestNetwork: SlotLeases;

  // with namespaces on, gives every imp its lease and every lease its devices, before any
  // operation resumes; with them off, only checks that no lease holds a namespace
  readonly restoreNetwork: () => Promise<void>;
  readonly bootTemplates: BootTemplates | null;
  readonly memoryWarm: MemoryWarm | null;
  readonly readCpuHost: () => { readonly hostCpus: number; readonly limitsEnforced: boolean };
  readonly readRebootReason: () => string | null;

  // what the steps of a start, a sleep and a capture ask of impd
  readonly wakeDependencies: LifeOperations['calls'];
}

export interface Imps
  extends
    ImpReads,
    ImpCommands,
    ImpWork,
    ImpGuests,
    ImpHostParts,
    Matching,
    Omit<SleepAttempts, 'sleepForShutdown'>,
    ShutdownSleeps,
    Recovery,
    Stops,
    Pick<Removals, 'destroyImp' | 'destroyImpId'>,
    Pick<Resizes, 'resizeDisk'>,
    Pick<Restarts, 'startRestart'>,
    Pick<Restores, 'startRestore'> {
  // refuses a name that clashes with the API host, before anything is written
  readonly requireFreeName: (
    name: string,
    project?: string | null,
    servicePorts?: ServicePorts,
  ) => void;

  // A memory snapshot fixes the vCPU count, so it changes only while the imp is stopped.
  readonly updateImp: (
    name: Parameters<typeof updateImp>[1],
    change: ImpUpdate,
  ) => Promise<UpdatedImp>;
}

// The whole life of every imp: its create, its starts, sleeps and wakes, its changes and its end
export function createLife(context: Readonly<LifeDeps>): Imps {
  const db = context.db;
  const readParts = context.readStopParts;
  const turns = createImpTurns(context, (imp) => checkLiveness(context, imp));

  const ops = createImpVmOps({
    ...context,
    readPartMetadata: (dial) => readPartMetadata(readParts(), dial),
  });

  const removals = createRemovals({ ...context, turns, stored: context.removals });
  const stops = createStops({ ...context, turns });
  const resizes = createResizes({ ...context, turns });

  const creates = createNewImps({
    ...context,
    turns,
    bootImp: ops.startNewImp,
    updateState: ops.updateState,
  });

  const rebootDeps = {
    ...context,
    ops,
    prepareRestart: (imp: HeldRecord) => prepareRestart(imp, readParts(), context.clock.schedule),
  };

  const restarts = createRestarts(rebootDeps);
  const restores = createRestores(rebootDeps);

  const recovery = createRecovery({
    ...context,
    turns,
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

  const matching = createMatching({ ...context, ...turns, ...ops.matchCalls });

  const attempts = createSleepAttempts({
    db,
    now: context.now,
    tryWithImp: turns.tryWithImp,
    countUses: (id) => context.tracker.count(id),
    sleepImp: ops.sleepImpVm,
  });

  const shutdown = createShutdownSleeps({
    db,
    admission: context.admission,
    turns,
    sleepForShutdown: attempts.sleepForShutdown,
    stopVMStarts: ops.stopVmStarts,
  });

  return {
    ...createImpReads({ db, turns }),
    ...createImpCommands({ requireCheck: context.requireCheck, turns, ops }),
    requireFreeName: (name, project, servicePorts) => {
      requireFreeName(context.config.https, name, project, servicePorts);
    },
    updateImp: (name, change) => updateImp({ context, turns }, name, change),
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
    countSessions: context.countSessions,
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
        readParts().map((part) => part.readMoveOmission?.(id) ?? Promise.resolve(null)),
      );

      return reports.filter((report) => report !== null);
    },
    requireMovable: async (id) => {
      for (const part of readParts()) {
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
    events: db.log,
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
    wakeDependencies: context.calls,
    probeAgent: context.vms.probeAgent,
    startRestart: restarts.startRestart,
    startRestore: restores.startRestore,
    resumeOpenWork: recovery.resumeOpenWork,
    retryParked: recovery.retryParked,
  };
}
