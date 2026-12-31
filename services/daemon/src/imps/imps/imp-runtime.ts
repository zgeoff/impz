import { ignoreRejection } from '@zgeoff/std';
import { checkStoredClaim } from '../../core/claims/check-stored-claim';
import { ImpClaimError } from '../../core/claims/imp-claim-error';
import { createSleepAttempts } from '../../core/life/sleep/create-sleep-attempts';
import type { SleepAttempts } from '../../core/life/sleep/create-sleep-attempts';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { createGuestListeners } from '../../core/uses/create-guest-listeners';
import { openGuest } from '../../core/uses/open-guest';
import type { CheckedTarget } from '../../core/write-imp/ask';
import type { ClaimToken } from '../../core/write-imp/claim';
import { requireTargetCaller } from '../../core/write-imp/require-target-caller';
import { listImps, updateImpActivity, updateImpRequest } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { ImpdError } from '../../platform/errors/impd-error';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import { openDialStream } from '../../vm/agent-client/dial-stream';
import type { DialStream, DialTarget } from '../../vm/agent-client/dial-stream';
import type { AgentExecRequest, ExecStream } from '../../vm/agent-client/exec-stream';
import { openAccept, openListener } from '../../vm/agent-client/open-listener';
import type { GuestListener, ListenSpec } from '../../vm/agent-client/open-listener';
import type { CreateProgramBackend, ExecBackend } from '../../vm/guest-channels/types';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import type { MemoryWarm } from '../../vm/runtime';
import { requireFeature } from '../../vm/sleep/require-feature';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import type { BootTemplates } from '../../vm/templates/boot-templates';
import type { ActivityTracker, ConnectionKind } from './activity-tracker';
import { dialImpAgent } from './dial-imp-agent';
import type {
  ImpClock,
  ImpDisk,
  ImpGuest,
  ImpHost,
  ImpMemory,
  ImpNetwork,
  ImpVms,
} from './imp-context';
import type { ImpVmOps } from './imp-vm-ops';
import { makeReconcileImps } from './make-reconcile-imps';
import { openBuilderExecStream } from './open-builder-exec-stream';
import { readNotAwakeError } from './read-not-awake-error';
import { restoreNetworkEarly } from './resume-slot-leases';

interface GuestOptions {
  readonly mode: 'wake' | 'wait' | 'now';
  readonly countAs: ConnectionKind | null;
  readonly isRequest?: boolean;
  readonly signal?: AbortSignal;
  readonly token?: ClaimToken;
}

export interface ImpRuntime extends ExecBackend, Omit<SleepAttempts, 'sleepForShutdown'> {
  readonly openBuilderExec: (
    imp: Pick<ImpRecord, 'id' | 'name' | 'project'>,
    request: AgentExecRequest,
    token: ClaimToken,
  ) => Promise<ExecStream>;

  readonly openDial: (
    name: string,
    target: DialTarget,
    kind: Extract<ConnectionKind, 'ssh' | 'tunnel'>,
    imp?: Readonly<ImpTarget>,
  ) => Promise<DialStream>;

  readonly openListener: (
    name: string,
    spec: ListenSpec,
    kind: Extract<ConnectionKind, 'ssh'> | null,
    imp?: Readonly<ImpTarget>,
  ) => Promise<GuestListener>;
  readonly openAccept: (
    imp: Readonly<ImpTarget>,
    listener: string,
    connection: number,
    kind: Extract<ConnectionKind, 'ssh' | 'tunnel'>,
  ) => Promise<DialStream>;

  readonly openAgentStream: <T extends { readonly close: () => void }>(
    target: Readonly<CheckedTarget>,
    open: (dial: AgentDial) => Promise<T>,
    feature?: AgentFeature,
  ) => Promise<T>;

  readonly readAgent: (
    target: Readonly<CheckedTarget>,
    feature?: AgentFeature,
  ) => Promise<Readonly<{ imp: ImpRecord; dial: AgentDial | null; isGone?: boolean }>>;

  readonly sendToAgent: <T>(
    target: Readonly<CheckedTarget>,
    send: (dial: AgentDial, imp: ImpRecord) => Promise<T>,
    feature?: AgentFeature,
  ) => Promise<T>;

  readonly observeGuest: (id: string) => ReturnType<ImpTurns['observeTurn']>;

  readonly openGuest: (
    target: Readonly<CheckedTarget>,
    options?: GuestOptions,
  ) => ReturnType<typeof openGuest<ImpRecord>>;

  readonly stopAdmission: () => void;
  readonly sleepAllImps: () => Promise<void>;

  // impd restarts in place on SIGHUP and leaves VMs running, so a wake or boot
  // under way must finish first, or its Firecracker has no record.
  readonly waitForLifecycle: () => Promise<void>;

  // with namespaces on, gives every imp its lease and every lease its devices, before any
  // operation resumes; with them off, only checks that no lease holds a namespace
  readonly restoreNetwork: () => Promise<void>;

  readonly retryPausedVms: () => Promise<void>;
  readonly reconcileImps: () => Promise<void>;

  readonly isImpBusy: (id: string) => boolean;

  // the refusal that parked work gives everyone who wants the imp
  readonly readParked: (id: string) => Refused | null;

  readonly countTurnQueue: (id: string) => number;

  readonly tryWhileRunning: (
    id: string,
    action: () => Promise<void>,
    vmID?: string,
  ) => Promise<boolean>;
  readonly tracker: ActivityTracker;

  readonly bootTemplates: BootTemplates | null;

  readonly memoryWarm: MemoryWarm | null;
}

interface ImpRuntimeParts {
  readonly createPrograms: CreateProgramBackend;
  readonly context: ImpHost &
    ImpClock &
    ImpVms &
    ImpMemory &
    ImpGuest &
    ImpNetwork &
    Pick<ImpDisk, 'sleepMemory'>;
  readonly turns: ImpTurns;
  readonly ops: ImpVmOps;
}

interface OpenStreamOptions<T extends { readonly close: () => void }> {
  // the imp to open on, read again by its ID
  readonly target: Readonly<CheckedTarget>;
  readonly kind: ConnectionKind | null;
  readonly open: (paths: ImpPaths, imp: ImpRecord, dial: AgentDial) => Promise<T | null>;
  readonly check?: (imp: ImpRecord) => void;
  readonly wake?: boolean;
  readonly token?: ClaimToken;
}

export function createImpRuntime(parts: ImpRuntimeParts): ImpRuntime {
  const context = parts.context;
  const turns = parts.turns;
  const ops = parts.ops;
  const recovery = makeReconcileImps(parts);
  const listeners = createGuestListeners();

  const acquire = async (
    named: Readonly<CheckedTarget>,
    options: GuestOptions,
    check?: (imp: ImpRecord) => void,
  ) => {
    turns.requireOutsideTransaction();

    // The boundary resolves a name once. All reads after reservation use only that ID.
    const resolved = named.kind === 'resolved' ? named.imp : await turns.findImp(named);
    const target = { ...named, kind: 'resolved', imp: resolved } as const;
    const id = target.imp.id;
    const write = options.isRequest === true ? updateImpRequest : updateImpActivity;

    const stamp = () => {
      const at = new Date(context.now());

      ignoreRejection(write(context.db, id, at), 'activity accounting is best effort');
    };

    const wait = options.signal === undefined ? {} : { signal: options.signal };

    return openGuest<ImpRecord>({
      check,
      admit: (imp) => {
        const refusal = checkStoredClaim(imp.claim, options.token, 'run');

        if (refusal !== null) {
          throw new ImpClaimError(refusal);
        }
      },
      mode: options.mode,
      ...wait,
      reserve: () =>
        options.countAs === null ? undefined : context.tracker.reserve(id, options.countAs, stamp),
      observe: () => turns.observeTurn(id, options.mode),
      read: async () => {
        const found = await turns.findImp(target);

        const vmId = found.state === 'running' ? found.vmId : null;

        const isRunning =
          vmId === null ? false : await context.vms.probeVm(buildFirecrackerHandle(vmId));

        await requireTargetCaller(context, target, found);

        return { imp: found, isRunning };
      },
      stamp,
      takeTurn: (bind) => {
        const started = performance.now();

        return turns.withImp(
          target,
          async (imp) => {
            options.signal?.throwIfAborted();

            if (imp.state !== 'running' && options.mode === 'wait') {
              throw await readNotAwakeError(context, imp);
            }

            if (imp.state === 'running') {
              bind(imp);

              return { imp, wokeMs: null };
            }

            const running = await ops.requireRunningImp(imp);

            const wokeMs = Math.round(performance.now() - started);

            await requireTargetCaller(context, target, running);

            bind(running);

            return { imp: running, wokeMs };
          },
          {
            ...wait,
            startsGuest: true,
            ...(options.token !== undefined && { token: options.token }),
          },
        );
      },
    });
  };

  const openStream = async <T extends { readonly close: () => void }>(
    options: OpenStreamOptions<T>,
  ): Promise<T> => {
    const guest = await acquire(
      options.target,
      {
        countAs: options.kind,
        ...(options.target.signal !== undefined && { signal: options.target.signal }),
        mode: options.wake === false ? 'wait' : 'wake',
        ...(options.token !== undefined && { token: options.token }),
      },
      options.check,
    );

    try {
      options.target.signal?.throwIfAborted();
      const imp = guest.imp;

      const stream = await options.open(
        context.findPaths(imp.id),
        imp,
        dialImpAgent(context.vms, imp),
      );

      if (stream === null) {
        guest.end();

        return await openStream({
          ...options,
          target: { ...options.target, kind: 'resolved', imp },
        });
      }

      if (options.target.signal?.aborted === true) {
        stream.close();
        options.target.signal.throwIfAborted();
      }

      return {
        ...stream,
        close: () => {
          guest.end();
          stream.close();
        },
      };
    } catch (error) {
      guest.end();
      throw error;
    }
  };

  const attempts = createSleepAttempts({
    db: context.db,
    now: context.now,
    tryWithImp: turns.tryWithImp,
    countUses: (id) => context.tracker.count(id),
    sleepImp: ops.sleepImpVm,
  });

  const openRuntimeGuest: ImpRuntime['openGuest'] = (target, options) =>
    acquire(target, options ?? { countAs: null, mode: 'wake' });

  const programs = parts.createPrograms({
    openGuest: openRuntimeGuest,
    withImp: (target, action, wait) =>
      turns.withImp(target, action, { ...wait, startsGuest: true }),
    dial: (imp) => dialImpAgent(context.vms, imp),
    findPaths: context.findPaths,
  });

  return {
    ...programs,
    openBuilderExec: (builder, request, token) =>
      openStream({
        target: { kind: 'resolved', imp: builder },
        token,
        kind: 'exec',
        open: (_paths, imp, dial) =>
          openBuilderExecStream(dial, imp.name, request, context.execStartTimer),
        wake: true,
      }),
    openDial: (name, target, kind, imp) =>
      openStream({
        target: imp ?? { kind: 'name', name },
        kind,
        open: (paths, _imp, dial) => {
          // An older agent dials a unix socket as root, past the socket's mode.
          const feature = target.network === 'unix' ? 'unix-dial-as-user' : 'ssh';

          requireFeature(paths, feature);

          return openDialStream(dial, target);
        },
      }),
    openListener: (name, spec, kind, imp) =>
      openStream({
        target: imp ?? { kind: 'name', name },
        kind,
        open: async (paths, guest, dial) => {
          const feature = spec.network === 'ssh-agent' ? 'agent-forwarding' : 'reverse-forward';

          requireFeature(paths, feature);

          const listener = await openListener(dial, spec);

          return listeners.register(guest, listener);
        },
      }),
    openAccept: (imp, listener, connection, kind) =>
      openStream({
        target: imp,
        kind,
        check: (guest) => {
          listeners.requireListener(guest, listener);
        },
        open: (_paths, guest, dial) =>
          openAccept(dial, listeners.requireListener(guest, listener), connection),

        // a sleep ends the listener with every client that waits on it
        wake: false,
      }),

    observeGuest: turns.observeActivity,

    openAgentStream: (target, open, feature) =>
      openStream({
        target,
        kind: 'exec',
        open: (paths, _imp, dial) => {
          if (feature !== undefined) {
            requireFeature(paths, feature);
          }

          return open(dial);
        },
      }),

    readAgent: async (target, feature) => {
      const guest = await acquire(target, { countAs: null, mode: 'now' });

      const imp = guest.imp;

      if (!guest.available) {
        return { imp, dial: null, isGone: guest.isGone };
      }

      const paths = context.findPaths(imp.id);

      if (feature !== undefined) {
        requireFeature(paths, feature);
      }

      return { imp, dial: dialImpAgent(context.vms, imp) };
    },

    sendToAgent: async (target, send, feature) => {
      const sent = await openStream({
        target,
        kind: 'exec',
        open: async (paths, imp, dial) => {
          if (feature !== undefined) {
            requireFeature(paths, feature);
          }

          const value = await send(dial, imp);

          return { value, close: () => {} };
        },
      });

      sent.close();

      return sent.value;
    },

    openGuest: openRuntimeGuest,

    trySleep: attempts.trySleep,

    stopAdmission: () => {
      context.admission.stop(new ImpdError('SERVICE_UNAVAILABLE', { message: 'impd is stopping' }));
      turns.stopAdmission();
    },
    sleepAllImps: async () => {
      ops.stopVmStarts();

      const imps = await listImps(context.db);

      await turns.withShutdownTurns(imps, async (imp) => {
        const refusal = await attempts.sleepForShutdown(imp);

        if (refusal !== null) {
          throw new ImpdError('SERVICE_UNAVAILABLE', {
            message: `imp ${imp.name} could not sleep: ${refusal.message}`,
          });
        }
      });
    },

    restoreNetwork: () => restoreNetworkEarly(context),

    reconcileImps: recovery.reconcileImps,
    retryPausedVms: recovery.retryPausedVms,

    waitForLifecycle: () => turns.waitForAll(),
    isImpBusy: (id) =>
      recovery.isWaitingForRam(id) ||
      turns.isTaken(id) ||
      context.listParked().some((entry) => entry.impIds.includes(id)),
    readParked: (id) => {
      const parked = context.listParked().find((entry) => entry.impIds.includes(id));

      return parked === undefined
        ? null
        : buildRefused(
            'PARKED',
            `Operation ${parked.id} is parked: ${parked.why}. Only remove works on this imp.`,
          );
    },
    countTurnQueue: (id) => turns.countQueued(id),
    isWaitingForYoungGuest: attempts.isWaitingForYoungGuest,

    tryWhileRunning: async (id, action, vmID) => {
      const result = await turns.tryWithImp(id, async (imp) => {
        if (imp?.state !== 'running' || (vmID !== undefined && vmID !== imp.vmId)) {
          return false;
        }

        await action();

        return true;
      });

      return result.ran && result.value;
    },

    tracker: context.tracker,
    bootTemplates: context.templates,
    memoryWarm: context.memoryWarm,
    readDiskFullError: attempts.readDiskFullError,
  };
}
