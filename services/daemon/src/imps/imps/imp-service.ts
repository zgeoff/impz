import type { JsonValue } from '@bufbuild/protobuf';
import type { ServicesList } from '@impz/agent-protocol';
import type { Imp } from '@impz/api';
import invariant from 'tiny-invariant';
import { restoreNetwork } from '../../core/life/leases/restore-network';
import type { LoadCalls } from '../../core/life/load/types';
import { createMatching } from '../../core/life/match/create-matching';
import { readOpenWakes } from '../../core/life/match/read-open-wakes';
import type { Matching } from '../../core/life/match/types';
import { writeWatchdogSnapshot } from '../../core/life/restart/write-watchdog-snapshot';
import type { StoredStops } from '../../core/life/stop/create-stored-stops';
import type {
  MoveOmission,
  ReadSnapshotMetadata,
  StopNotice,
  StopPart,
} from '../../core/life/stop/types';
import type { WakeDependencies } from '../../core/life/vms/types';
import { isRefused } from '../../core/tables/refused';
import type { HeldRecord } from '../../core/turns/types';
import type { Claim, ClaimToken } from '../../core/write-imp/claim';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpClaimColumns } from '../../platform/db/to-imp-claim';
import { ImpdError } from '../../platform/errors/impd-error';
import type { TryResult } from '../../platform/process/keyed-mutex';
import type { CreateProgramBackend } from '../../vm/guest-channels/types';
import type { ResourceDelta } from '../../vm/host/resource-delta';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { readBootStatus } from './boot-status';
import type { BootStatus } from './boot-status';
import { createImpCreates } from './create-imp-creates';
import type { ImpCreateOperations, ImpCreates } from './create-imp-creates';
import { createWakeDependencies } from './create-wake-dependencies';
import { dialImpAgent } from './dial-imp-agent';
import type { ImpCommands } from './imp-commands';
import {
  buildCreateCalls,
  buildRemovalSteps,
  createImpCommands,
  fitHostDisk,
  wireImpTurns,
} from './imp-commands';
import { createImpContext } from './imp-context';
import type { ImpVms, ImpServiceDeps as ServiceDeps } from './imp-context';
import { createImpPresenter } from './imp-presenter';
import { createImpRuntime } from './imp-runtime';
import type { ImpRuntime } from './imp-runtime';
import { createImpVmOps } from './imp-vm-ops';
import type { ImpVmOps } from './imp-vm-ops';
import { readRunningImpUsage } from './read-running-imp-usage';

export interface ImpServiceDeps extends ServiceDeps {
  readonly encodeClaim: (claim: Claim) => ImpClaimColumns;
  readonly readClaimToken: (imp: ImpRecord) => ClaimToken | undefined;
  readonly createPrograms: CreateProgramBackend;
  readonly impParts: {
    readonly stop: readonly StopPart[];
    readonly fieldPresenters: Parameters<typeof createImpPresenter>[1];
  };
  readonly storedStops: StoredStops;
}

type ResourceListener = (deltas: readonly ResourceDelta[]) => void;

interface CallerTurn {
  readonly signal?: AbortSignal;
  readonly token?: ClaimToken;
}

interface MoveTurn {
  readonly token?: ClaimToken;
  readonly removal?: 'internal';
}

export type RunCreate = ImpCreates['runCreate'];

interface ImpCheckpointHooks {
  readonly destroyImpId: ImpCommands['destroyImpId'];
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
  readonly toApi: (imp: ImpRecord) => Promise<Imp>;
  readonly readRecordApi: (imp: ImpRecord, atMs: number) => Imp;

  // the creates that run as durable operations, once the program has the operations' runner
  readonly connectCreates: (operations: ImpCreateOperations) => ImpCreates;
}

export type ImpService = ImpCommands &
  Pick<
    ImpRuntime,
    'openExec' | 'openBuilderExec' | 'openAttach' | 'openDial' | 'openListener' | 'openAccept'
  > & {
    readonly countSessions: (imp: ImpRecord) => Promise<number | undefined>;
    readonly readBootStatus: (imp: ImpRecord) => Promise<BootStatus>;

    readonly guestNetwork: ImpVms['guestNetwork'];

    readonly isUnmergeable: (id: string) => boolean;

    readonly events: ImpEventLog;
    readonly toApi: ImpCheckpointHooks['toApi'];

    readonly sampleResources: () => Promise<void>;
    readonly subscribeResources: (listener: ResourceListener) => () => void;
    readonly readCpuHost: () => { readonly hostCpus: number; readonly limitsEnforced: boolean };

    readonly readRebootReason: () => string | null;

    // what the steps of a start, a sleep and a capture ask of impd, which the core's loads and the
    // VM runtime take when they are built
    readonly wakeDependencies: LoadCalls & WakeDependencies;
  };

export type Imps = ImpService &
  ImpRuntime &
  Matching &
  ImpCheckpointHooks & {
    // with namespaces on, gives every imp its lease and every lease its devices, before any
    // operation resumes; with them off, only checks that no lease holds a namespace
    readonly restoreNetwork: () => Promise<void>;
    readonly probeAgent: ImpVms['vms']['probeAgent'];
    readonly startRestart: ImpCreates['startRestart'];
    readonly readStopGuest: (imp: ImpRecord, signal: AbortSignal) => Promise<StopNotice['guest']>;
    readonly readSleptServices: (imp: Pick<ImpRecord, 'id'>) => Promise<ServicesList | undefined>;
    readonly observeStop: ImpVmOps['observeStop'];
  };

export function createImpService(
  deps: ImpServiceDeps,
  connectRemovals: (steps: ReturnType<typeof buildRemovalSteps>) => {
    readonly remove: (imp: HeldRecord, caller?: ImpTarget['caller']) => Promise<void>;
    readonly resume: (imp: HeldRecord, id: string) => Promise<void>;
  },
): Imps {
  const context = createImpContext(deps);
  const turns = wireImpTurns(context);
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
  let creates: ImpCreates | undefined;
  const countSessions = deps.countSessions ?? (() => Promise.resolve(undefined));
  const presenter = createImpPresenter(context, deps.impParts.fieldPresenters);
  const events = context.db.log;

  const resourceListeners = new Set<ResourceListener>();

  const removals = connectRemovals(buildRemovalSteps(context));

  const commands = createImpCommands({
    context,
    turns,
    ops,
    presenter,
    startGrow: (imp, bytes, caller) => {
      invariant(creates);

      return creates.startGrow(imp, bytes, caller);
    },
    remove: removals.remove,
  });

  const matching = createMatching({ ...context, ...turns, ...ops.matchCalls });

  const runtime = createImpRuntime({
    context,
    turns,
    ops,
    createPrograms: deps.createPrograms,
    isWaitingForRAM: matching.isWaitingForRAM,
  });

  return {
    ...commands,
    ...runtime,
    ...matching,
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
    readStopGuest: async (imp, signal) => {
      if (imp.state !== 'running' || imp.vmId === null) {
        return null;
      }

      const ready = await context.vms
        .probeAgent(buildFirecrackerHandle(imp.vmId), 1000)
        .catch(() => false);

      if (!ready) {
        return null;
      }

      return {
        vmId: imp.vmId,
        dial: () => {
          signal.throwIfAborted();

          return dialImpAgent(context.vms, imp).connect(1024, signal);
        },
      };
    },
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
    toApi: presenter.readApi,
    readRecordApi: presenter.readRecordApi,
    connectCreates: (operations) => {
      creates = createImpCreates({
        encodeClaim: deps.encodeClaim,
        readClaimToken: deps.readClaimToken,
        createCalls: buildCreateCalls(context),
        fitHost: (imp) => fitHostDisk(context, imp),
        snapshot: (imp, operationId) =>
          writeWatchdogSnapshot(
            { ...context, withSleepSlot: ops.withSleepSlot, saveMemory: context.saves.sleepVM },
            imp,
            operationId,
          ),
        registered: parts,
        context,
        turns,
        ops,
        operations,
        resumeRemoval: removals.resume,
      });

      return creates;
    },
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
    readRebootReason: () => (context.kernelOops.isOopsed() ? 'a kernel oops' : null),
    wakeDependencies: createWakeDependencies(context),
    subscribeResources: (listener) => {
      resourceListeners.add(listener);

      return () => {
        resourceListeners.delete(listener);
      };
    },
    probeAgent: context.vms.probeAgent,
    startRestart: (imp, action) => {
      invariant(creates);

      return creates.startRestart(imp, action);
    },
  };
}
