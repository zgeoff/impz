import type { Activity, InnerStatus } from '@impz/agent-protocol';
import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { createTrySleep } from '../../core/turns/create-try-sleep';
import type { SleepOutcome, SleepPolicy, TrySleep } from '../../core/turns/create-try-sleep';
import type { HeldRecord } from '../../core/turns/types';
import { createGuestListeners } from '../../core/uses/create-guest-listeners';
import { openGuest } from '../../core/uses/open-guest';
import {
  listImps,
  readImpById,
  updateImpActivity,
  updateImpRequest,
} from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireApprovedPlacement } from '../../platform/db/require-approved-placement';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import { buildBuilderError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import { openDialStream } from '../../vm/agent-client/dial-stream';
import type { DialStream, DialTarget } from '../../vm/agent-client/dial-stream';
import { openAttachStream } from '../../vm/agent-client/exec-stream';
import type {
  AgentAttachRequest,
  AgentExecRequest,
  ExecStream,
} from '../../vm/agent-client/exec-stream';
import { openAccept, openListener } from '../../vm/agent-client/open-listener';
import type { GuestListener, ListenSpec } from '../../vm/agent-client/open-listener';
import { toSeenSessions } from '../../vm/agent-client/seen-session';
import { sendActivity, sendPing } from '../../vm/agent-client/send-agent-request';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import type { MemoryWarm } from '../../vm/runtime';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { isDiskFullError } from '../../vm/storage/disk-full-error';
import type { BootTemplates } from '../../vm/templates/boot-templates';
import type { OpenedExec } from '../exec/exec-session';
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
import { makeRebuildPoolCharges } from './make-rebuild-pool-charges';
import { makeReconcileImps } from './make-reconcile-imps';
import type { YoungGuestWait } from './make-sleep-imp-vm';
import { openBuilderExecStream } from './open-builder-exec-stream';
import { openImpExec } from './open-imp-exec';
import { readNotAwakeError } from './read-not-awake-error';
import { requireFeature } from './require-feature';
import { restoreNetworkEarly } from './resume-slot-leases';
import { findSessionLogImp } from './session-logs/find-session-log-imp';
import { withColdBoots } from './with-cold-boots';

interface GuestOptions {
  readonly mode: 'wake' | 'wait' | 'now';
  readonly countAs: ConnectionKind | null;
  readonly isRequest?: boolean;
  readonly signal?: AbortSignal;
}

export interface ImpRuntime {
  readonly openExec: (
    name: string,
    request: AgentExecRequest,
    feature?: AgentFeature,
    target?: Readonly<ImpTarget>,
  ) => Promise<OpenedExec>;

  readonly openBuilderExec: (name: string, request: AgentExecRequest) => Promise<ExecStream>;

  readonly openAttach: (
    name: string,
    request: AgentAttachRequest,
    target?: Readonly<ImpTarget>,
  ) => Promise<OpenedExec>;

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
    target: Readonly<ImpTarget>,
    open: (dial: AgentDial) => Promise<T>,
    feature?: AgentFeature,
  ) => Promise<T>;

  readonly readAgent: (
    target: Readonly<ImpTarget>,
    feature?: AgentFeature,
  ) => Promise<Readonly<{ imp: ImpRecord; dial: AgentDial | null; isGone?: boolean }>>;

  readonly sendToAgent: <T>(
    target: Readonly<ImpTarget>,
    send: (dial: AgentDial) => Promise<T>,
    feature?: AgentFeature,
  ) => Promise<T>;

  readonly readActivity: (imp: ImpRecord) => Promise<Activity | null>;

  readonly openGuest: (
    target: Readonly<ImpTarget>,
    options?: GuestOptions,
  ) => ReturnType<typeof openGuest<ImpRecord>>;

  readonly trySleepImp: TrySleep;

  readonly stopAdmission: () => void;
  readonly sleepAllImps: () => Promise<void>;

  readonly sweepSessionLogs: () => Promise<void>;

  // impd restarts in place on SIGHUP and leaves VMs running, so a wake or boot
  // under way must finish first, or its Firecracker has no record.
  readonly waitForLifecycle: () => Promise<void>;

  // with namespaces on, gives every imp its lease and every lease its devices, before any
  // operation resumes; with them off, only checks that no lease holds a namespace
  readonly restoreNetwork: () => Promise<void>;

  readonly reconcileImps: () => Promise<void>;

  // before anything asks the pool for pages after a restart
  readonly rebuildPoolCharges: () => Promise<void>;

  readonly isImpBusy: (id: string) => boolean;

  readonly countTurnQueue: (id: string) => number;

  readonly isWaitingForYoungGuest: (id: string) => boolean;

  readonly tryWhileRunning: (id: string, action: () => Promise<void>) => Promise<boolean>;
  readonly tracker: ActivityTracker;

  readonly bootTemplates: BootTemplates | null;

  readonly memoryWarm: MemoryWarm | null;

  readonly readDiskFullError: () => Error | null;
}

interface ImpRuntimeParts {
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

const INNER_PING_TIMEOUT_MS = 1000;

interface OpenStreamOptions<T extends { readonly close: () => void }> {
  // the imp to open on, read again by its ID
  readonly target: Readonly<ImpTarget>;
  readonly kind: ConnectionKind | null;
  readonly open: (paths: ImpPaths, imp: ImpRecord, dial: AgentDial) => Promise<T | null>;
  readonly check?: (imp: ImpRecord) => void;
  readonly wake?: boolean;
  readonly isBuilderAllowed?: boolean;
}

export function createImpRuntime(parts: ImpRuntimeParts): ImpRuntime {
  const context = parts.context;
  const turns = parts.turns;
  const ops = parts.ops;
  const lastDiskFull: { error: Error | null } = { error: null };

  const youngGuestWaits = new Set<string>();

  const listeners = createGuestListeners();

  const acquire = async (
    named: Readonly<ImpTarget>,
    options: GuestOptions,
    isBuilderAllowed = false,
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
      mode: options.mode,
      ...wait,
      reserve: () =>
        options.countAs === null ? undefined : context.tracker.reserve(id, options.countAs, stamp),
      observe: () => turns.observeTurn(id, options.mode),
      read: async () => {
        const found = await turns.findImp(target);

        if (found.kind === 'builder' && !isBuilderAllowed) {
          throw buildBuilderError(formatImpRef(found));
        }

        const vmId = found.state === 'running' ? found.vmId : null;

        const isRunning =
          vmId === null ? false : await context.vms.probeVm(buildFirecrackerHandle(vmId));

        await requireLiveCaller(context.db, target.caller, context.now());

        if (target.approved !== undefined) {
          requireApprovedPlacement(found, target.approved);
        }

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

            const running = imp.state === 'running' ? imp : await ops.requireRunningImp(imp);
            const wokeMs = imp.state === 'running' ? null : Math.round(performance.now() - started);

            bind(running);

            return { imp: running, wokeMs };
          },
          wait,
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
      },
      options.isBuilderAllowed,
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

  const isSleepAllowed = (imp: ImpRecord, policy: SleepPolicy): boolean => {
    if (imp.state !== 'running' || imp.kind === 'builder' || context.tracker.count(imp.id) > 0) {
      return false;
    }

    if (imp.holdUntil !== null && imp.holdUntil.getTime() > context.now()) {
      return false;
    }

    return (
      policy.by === 'governor' ||
      Math.max(imp.lastActiveAt.getTime(), imp.lastRequestAt?.getTime() ?? 0) <= policy.seenActiveAt
    );
  };

  const buildYoungGuestWait = (id: string, policy: SleepPolicy): YoungGuestWait => {
    if (policy.by === 'governor') {
      return { wait: false };
    }

    const probeWanted = async (): Promise<boolean> => {
      youngGuestWaits.add(id);

      const fresh = await readImpById(context.db, id);

      return fresh !== undefined && isSleepAllowed(fresh, policy);
    };

    return { wait: true, isWanted: probeWanted };
  };

  const sleepIfRunning = async (
    imp: HeldRecord,
    how: 'shutdown' | 'ifUnused',
    reason: string,
    youngGuest?: YoungGuestWait,
  ): Promise<SleepOutcome> => {
    try {
      const after = await ops.sleepImpVm(imp, how, reason, youngGuest);

      return after.state === 'sleeping' ? 'slept' : 'skipped';
    } catch (error) {
      if (isDiskFullError(error)) {
        lastDiskFull.error = error;

        return 'diskFull';
      }

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('could not sleep: {error}', { error: getErrorMessage(error) });

      return 'failed';
    } finally {
      youngGuestWaits.delete(imp.id);
    }
  };

  return {
    openExec: (name, request, feature, target) =>
      openStream({
        target: target ?? { kind: 'name', name },
        kind: 'exec',
        open: async (paths, imp): Promise<OpenedExec | null> => {
          const stream = await openImpExec(parts, {
            request,
            feature,
            paths,
            imp,
            caller: target?.caller,
            signal: target?.signal,
          });

          return stream === null ? null : { ...stream, impId: imp.id, name: imp.name };
        },
      }),
    openBuilderExec: (name, request) =>
      openStream({
        target: { kind: 'name', name },
        kind: 'exec',
        open: (_paths, imp, dial) =>
          openBuilderExecStream(dial, imp.name, request, context.execStartTimer),
        wake: true,
        isBuilderAllowed: true,
      }),
    openAttach: (name, request, target) =>
      openStream({
        target: target ?? { kind: 'name', name },
        kind: 'exec',
        open: async (_paths, imp, dial): Promise<OpenedExec> => ({
          ...(await withColdBoots(context, imp, openAttachStream(dial, request))),
          impId: imp.id,
          name: imp.name,
        }),
        wake: request.wake ?? true,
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

    readActivity: async (imp) => {
      const dial = dialImpAgent(context.vms, imp);

      try {
        const [activity, ping] = await Promise.all([
          sendActivity(dial),
          sendPing(dial, INNER_PING_TIMEOUT_MS).catch(() => null),
        ]);

        const seen = toSeenSessions(activity.sessions, new Date(context.now()));

        context.sessions.record(imp.id, seen);
        context.sessionLogs.observe(findSessionLogImp(context, imp), activity.sessions);

        updateInner(context, imp.id, ping?.inner);

        return activity;
      } catch {
        context.inners.forget(imp.id);

        return null;
      }
    },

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
        open: async (paths, _imp, dial) => {
          if (feature !== undefined) {
            requireFeature(paths, feature);
          }

          const value = await send(dial);

          return { value, close: () => {} };
        },
      });

      sent.close();

      return sent.value;
    },

    openGuest: (target, options) => acquire(target, options ?? { countAs: null, mode: 'wake' }),

    trySleepImp: createTrySleep<HeldRecord | undefined>(turns.tryWithImp, (imp, reason, policy) =>
      imp !== undefined && isSleepAllowed(imp, policy)
        ? sleepIfRunning(imp, 'ifUnused', reason, buildYoungGuestWait(imp.id, policy))
        : Promise.resolve<SleepOutcome>('skipped'),
    ),

    stopAdmission: turns.stopAdmission,
    sleepAllImps: async () => {
      ops.stopVmStarts();

      const imps = await listImps(context.db);

      await turns.withShutdownTurns(imps, async (imp) => {
        const outcome = await sleepIfRunning(imp, 'shutdown', 'impd is stopping');

        if (outcome !== 'slept') {
          throw new ImpdError('SERVICE_UNAVAILABLE', {
            message: `imp ${imp.name} could not sleep: ${outcome}`,
          });
        }
      });
    },

    sweepSessionLogs: async () => {
      const imps = await listImps(context.db);

      await context.sessionLogs.sweep(imps.map((imp) => findSessionLogImp(context, imp)));
    },

    restoreNetwork: () => restoreNetworkEarly(context),

    reconcileImps: makeReconcileImps(parts),
    rebuildPoolCharges: makeRebuildPoolCharges(context),

    waitForLifecycle: () => turns.waitForAll(),
    isImpBusy: (id) =>
      turns.isTaken(id) || context.listParked().some((entry) => entry.impIds.includes(id)),
    countTurnQueue: (id) => turns.countQueued(id),
    isWaitingForYoungGuest: (id) => youngGuestWaits.has(id),

    tryWhileRunning: async (id, action) => {
      const result = await turns.tryWithImp(id, async (imp) => {
        if (imp?.state !== 'running') {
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
    readDiskFullError: () => lastDiskFull.error,
  };
}

function updateInner(context: ImpGuest, impId: string, inner: InnerStatus | undefined): void {
  if (inner === undefined) {
    context.inners.forget(impId);

    return;
  }

  context.inners.record(impId, inner);
}
