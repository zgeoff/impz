import type { Imp } from '@impz/api';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import type { TryResult } from '../../platform/process/keyed-mutex';
import type { ResourceDelta } from '../../platform/telemetry/resource-delta';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import type { WakeDependencies } from '../../vm/runtime/types';
import type { AgentWatchdog } from '../../vm/watchdog/agent-watchdog';
import { createFileApi } from '../files/file-api';
import type { FileApi } from '../files/file-api';
import { readBootStatus } from './boot-status';
import type { BootStatus } from './boot-status';
import { createImpCreates } from './create-imp-creates';
import type { ImpCreateOperations, ImpCreates } from './create-imp-creates';
import { createWakeDependencies } from './create-wake-dependencies';
import { dialImpAgent } from './dial-imp-agent';
import type { ImpCommands } from './imp-commands';
import { createImpCommands } from './imp-commands';
import { createImpContext } from './imp-context';
import type { ImpClock, ImpDisk, ImpHost, ImpServiceDeps, ImpVms } from './imp-context';
import { createImpLeases } from './imp-leases';
import type { ImpLeases } from './imp-leases';
import { createImpLock } from './imp-lock';
import type { ImpLock, LockedImp } from './imp-lock';
import { createImpPresenter } from './imp-presenter';
import { createImpRuntime } from './imp-runtime';
import type { ImpRuntime } from './imp-runtime';
import { createImpVmOps } from './imp-vm-ops';
import type { ImpVmOps } from './imp-vm-ops';
import { KERNEL_OOPS_REASON } from './kernel-oops-watch';
import { makeMemoryFork } from './make-memory-fork';
import type { MemoryFork } from './make-memory-fork';
import { readRunningImpUsage } from './read-running-imp-usage';
import { createServicePortStore } from './services/create-service-port-store';
import { createServiceApi } from './services/service-api';
import type { ServiceApi } from './services/service-api';
import { findSessionLogImp } from './session-logs/find-session-log-imp';
import { countSessions } from './sessions/count-sessions';
import { createSessionService } from './sessions/session-service';
import type { SessionService } from './sessions/session-service';

export type { ImpServiceDeps } from './imp-context';

type ResourceListener = (deltas: readonly ResourceDelta[]) => void;

export interface ImpCheckpointHooks {
  readonly createImp: ImpCommands['createImp'];

  readonly destroyImpId: ImpCommands['destroyImpId'];
  readonly destroyStagedImp: ImpCommands['destroyStagedImp'];
  readonly lockImp: <T>(name: ImpTarget, action: (imp: LockedImp) => Promise<T>) => Promise<T>;

  readonly lockImpId: <T>(
    id: string,
    action: (imp: LockedImp | undefined) => Promise<T>,
  ) => Promise<T>;

  // as `lockImpId`, and takes an imp whose restore is not settled too
  readonly lockParkedImpId: ImpCheckpointHooks['lockImpId'];

  readonly tryLockImpId: <T>(
    id: string,
    action: (imp: LockedImp | undefined) => Promise<T>,
  ) => Promise<TryResult<T>>;

  readonly haltImp: (imp: LockedImp, graceful?: boolean) => Promise<LockedImp>;

  readonly bootImp: (imp: LockedImp) => Promise<LockedImp>;

  // closes the session logs of a guest that is gone
  readonly endSessionLogs: (imp: LockedImp) => Promise<void>;

  readonly requireRunningImp: (imp: LockedImp) => Promise<LockedImp>;

  // forks a running imp's memory into a new imp
  readonly memoryFork: MemoryFork;
  readonly dialImp: (imp: Pick<ImpRecord, 'name' | 'vmId'>) => AgentDial;
  readonly toApi: (imp: ImpRecord) => Promise<Imp>;

  // the creates that run as durable operations, once the program has the operations' runner
  readonly connectCreates: (operations: ImpCreateOperations) => ImpCreates;
}

export type ImpService = ImpCommands &
  ImpLeases &
  SessionService &
  ServiceApi &
  FileApi &
  Pick<
    ImpRuntime,
    | 'openExec'
    | 'openBuilderExec'
    | 'openAttach'
    | 'openDial'
    | 'openListener'
    | 'openAccept'
    | 'recordActivity'
    | 'recordRequest'
  > & {
    readonly countSessions: (imp: ImpRecord) => Promise<number | undefined>;
    readonly readBootStatus: (imp: ImpRecord) => Promise<BootStatus>;

    // the network services register a drain of their own on it
    readonly guestNetwork: ImpVms['guestNetwork'];

    readonly isUnmergeable: (id: string) => boolean;

    readonly events: ImpEventLog;
    readonly toApi: ImpCheckpointHooks['toApi'];

    readonly sampleResources: () => Promise<void>;
    readonly subscribeResources: (listener: ResourceListener) => () => void;
    readonly readCpuHost: () => { readonly hostCpus: number; readonly limitsEnforced: boolean };

    readonly readRebootReason: () => string | null;

    // what the steps of a wake ask of impd, which the VM runtime takes when it is built
    readonly wakeDependencies: WakeDependencies;
  };

export type Imps = ImpService &
  ImpRuntime &
  ImpCheckpointHooks & {
    readonly watchdog: AgentWatchdog;
  };

export type CreateImpWatchdog = (
  context: ImpHost & ImpClock & ImpVms & ImpDisk,
  lock: ImpLock,
  ops: ImpVmOps,
) => AgentWatchdog;

export function createImpService(deps: ImpServiceDeps, createWatchdog: CreateImpWatchdog): Imps {
  const context = createImpContext(deps);
  const lock = createImpLock(context);
  const ops = createImpVmOps(context);
  const watchdog = createWatchdog(context, lock, ops);
  const presenter = createImpPresenter(context, watchdog.readSilentSince);
  const events = context.db.log;

  const resourceListeners = new Set<ResourceListener>();

  const leases = createImpLeases({ context, lock, ops, presenter });
  const commands = createImpCommands({ context, lock, ops, presenter, leases });
  const runtime = createImpRuntime({ context, lock, ops });

  const sessions = createSessionService({
    context,
    lock,
    requireRunning: runtime.requireRunning,
  });

  return {
    ...commands,
    ...leases,
    ...runtime,
    ...sessions,
    ...createServiceApi({
      runtime,
      events,
      ports: createServicePortStore({
        db: context.db,
        https: context.config.https,
        lockImp: lock.withImp,
      }),
      requireLive: (caller) => requireLiveCaller(context.db, caller, context.now()),
      clock: context.clock,
      readSleptServices: async (imp) => {
        const meta = await context.sleepMemory.readMeta(imp.id);

        return meta?.services;
      },
    }),
    ...createFileApi({ runtime }),
    countSessions: (imp) => countSessions(context, imp),
    readBootStatus: async (imp) => {
      const meta = imp.state === 'sleeping' ? await context.sleepMemory.readMeta(imp.id) : null;

      return readBootStatus(imp, context.findPaths(imp.id), context.identity, meta);
    },
    guestNetwork: context.guestNetwork,
    isUnmergeable: (id) => context.mergeFlags.isLost(id),
    lockImp: lock.withImp,
    lockImpId: (id, action) => lock.withImpId(id, action, { isMove: true }),
    lockParkedImpId: (id, action) =>
      lock.withImpId(id, action, { isMove: true, isParkedAllowed: true }),
    tryLockImpId: lock.tryWithImpId,
    haltImp: ops.stopImpVm,
    bootImp: (imp) => ops.startImpVm(imp, 'restore'),
    endSessionLogs: (imp) => context.sessionLogs.endImp(findSessionLogImp(context, imp)),
    requireRunningImp: ops.requireRunningImp,
    memoryFork: makeMemoryFork(context, ops),
    dialImp: (imp) => dialImpAgent(context.vms, imp),
    toApi: presenter.readApi,
    connectCreates: (operations) => createImpCreates({ context, lock, ops, operations }),
    events,
    sampleResources: async () => {
      const deltas = await readRunningImpUsage(context);

      for (const listener of resourceListeners) {
        listener(deltas);
      }
    },
    readCpuHost: () => ({
      hostCpus: context.host.hostCpus,
      limitsEnforced: context.host.cgroups?.isEnforced ?? false,
    }),
    readRebootReason: () => (context.kernelOops.isOopsed() ? KERNEL_OOPS_REASON : null),
    wakeDependencies: createWakeDependencies(context),
    subscribeResources: (listener) => {
      resourceListeners.add(listener);

      return () => {
        resourceListeners.delete(listener);
      };
    },
    watchdog,
  };
}
