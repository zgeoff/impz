import type { Activity, InnerStatus } from '@impz/agent-protocol';
import { formatImpRef, parseImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { listColdBoots } from '../../platform/db/list-cold-boots';
import {
  listImps,
  readImpById,
  updateImpActivity,
  updateImpRequest,
} from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import {
  buildBuilderError,
  buildInvalidStateError,
  isMovingError,
} from '../../platform/errors/build-not-found-error';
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
import type { ImpLock, LockedImp } from './imp-lock';
import type { ImpVmOps } from './imp-vm-ops';
import { makeLockFreeSleep } from './lock-free-sleep';
import type { LockFreeSleep, SleepOutcome, SleepPolicy } from './lock-free-sleep';
import { makeRebuildPoolCharges } from './make-rebuild-pool-charges';
import { makeReconcileImps } from './make-reconcile-imps';
import type { YoungGuestWait } from './make-sleep-imp-vm';
import { openBuilderExecStream } from './open-builder-exec-stream';
import { openImpExec } from './open-imp-exec';
import { requireFeature } from './require-feature';
import { restoreNetworkEarly } from './resume-slot-leases';
import { findSessionLogImp } from './session-logs/find-session-log-imp';
import { withColdBoots } from './with-cold-boots';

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

  // the reference is an imp ID, a name or project/name
  readonly recordActivity: (reference: string) => Promise<void>;
  readonly recordRequest: (impId: string) => Promise<void>;

  readonly openAgentStream: <T extends { readonly close: () => void }>(
    target: Readonly<ImpTarget>,
    open: (dial: AgentDial) => Promise<T>,
    feature?: AgentFeature,
  ) => Promise<T>;

  readonly readAgent: (
    target: Readonly<ImpTarget>,
    feature?: AgentFeature,
  ) => Promise<{ readonly imp: ImpRecord; readonly dial: AgentDial | null }>;

  readonly sendToAgent: <T>(
    target: Readonly<ImpTarget>,
    send: (dial: AgentDial) => Promise<T>,
    feature?: AgentFeature,
  ) => Promise<T>;

  readonly readActivity: (imp: ImpRecord) => Promise<Activity | null>;

  readonly requireRunning: (
    target: Readonly<ImpTarget>,
    onFound?: (imp: ImpRecord) => void,
  ) => Promise<{ readonly imp: ImpRecord; readonly wokeMs: number | null }>;

  readonly trySleepImp: LockFreeSleep;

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

  readonly countLockQueue: (id: string) => number;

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
  readonly lock: ImpLock;
  readonly ops: ImpVmOps;
}

const INNER_PING_TIMEOUT_MS = 1000;

interface OpenStreamOptions<T extends { readonly close: () => void }> {
  // the imp to open on, read again by its ID
  readonly target: Readonly<ImpTarget>;
  readonly kind: ConnectionKind | null;
  readonly open: (paths: ImpPaths, imp: ImpRecord, dial: AgentDial) => Promise<T>;
  readonly wake?: boolean;
  readonly isBuilderAllowed?: boolean;
}

export function createImpRuntime(parts: ImpRuntimeParts): ImpRuntime {
  const context = parts.context;
  const lock = parts.lock;
  const ops = parts.ops;
  const lastDiskFull: { error: Error | null } = { error: null };

  const youngGuestWaits = new Set<string>();

  const requireRunningImp = async (
    target: Readonly<ImpTarget>,
    onFound: ((imp: ImpRecord) => void) | undefined,
    isBuilderAllowed: boolean,
  ) => {
    const found = await lock.findImp(target);

    if (found.kind === 'builder' && !isBuilderAllowed) {
      throw buildBuilderError(formatImpRef(found));
    }

    onFound?.(found);

    if (found.state === 'running' && !lock.isLocked(found.id)) {
      await requireLiveCaller(context.db, target.caller, context.now());

      return { imp: found, wokeMs: null };
    }

    const started = performance.now();

    return lock.withImp(buildLockTarget(found, target), async (imp) => {
      if (imp.state === 'running') {
        return { imp, wokeMs: null };
      }

      const running = await ops.requireRunningImp(imp);

      return { imp: running, wokeMs: Math.round(performance.now() - started) };
    });
  };

  const requireRunning: ImpRuntime['requireRunning'] = (target, onFound) =>
    requireRunningImp(target, onFound, false);

  const requireAwake = async (
    target: Readonly<ImpTarget>,
    onFound: ((imp: ImpRecord) => void) | undefined,
  ) => {
    const found = await lock.findImp(target);

    if (found.kind === 'builder') {
      throw buildBuilderError(formatImpRef(found));
    }

    if (found.state === 'running' && !lock.isLocked(found.id)) {
      await requireLiveCaller(context.db, target.caller, context.now());

      onFound?.(found);

      return { imp: found, wokeMs: null };
    }

    return lock.withImp(buildLockTarget(found, target), async (imp) => {
      if (imp.state !== 'running') {
        throw await readNotAwakeError(context, imp);
      }

      onFound?.(imp);

      return { imp, wokeMs: null };
    });
  };

  const openStream = async <T extends { readonly close: () => void }>(
    options: OpenStreamOptions<T>,
  ): Promise<T> => {
    const kind = options.kind;
    const wake = options.wake ?? true;
    const isBuilderAllowed = options.isBuilderAllowed ?? false;
    const opened = { release: () => {} };
    const target = options.target;

    const onFound = (found: ImpRecord) => {
      if (kind !== null) {
        opened.release = context.tracker.open(found.id, kind);
      }
    };

    try {
      const running = wake
        ? await requireRunningImp(target, onFound, isBuilderAllowed)
        : await requireAwake(target, onFound);

      const imp = running.imp;

      await updateImpActivity(context.db, imp.id, new Date(context.now()));

      const stream = await options.open(
        context.findPaths(imp.id),
        imp,
        dialImpAgent(context.vms, imp),
      );

      return {
        ...stream,
        close: () => {
          opened.release();
          stream.close();
        },
      };
    } catch (error) {
      opened.release();
      throw error;
    }
  };

  const isSleepAllowed = (imp: ImpRecord, policy: SleepPolicy): boolean => {
    if (imp.kind === 'builder' || context.tracker.count(imp.id) > 0) {
      return false;
    }

    if (imp.holdUntil !== null && imp.holdUntil.getTime() > context.now()) {
      return false;
    }

    return policy.by === 'governor' || imp.lastActiveAt.getTime() <= policy.seenActiveAt;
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
    imp: LockedImp | undefined,
    reason: string,
    youngGuest?: YoungGuestWait,
  ): Promise<SleepOutcome> => {
    if (imp?.state !== 'running') {
      return 'skipped';
    }

    try {
      const after = await ops.sleepImpVm(imp, reason, youngGuest);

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
        open: async (paths, imp): Promise<OpenedExec> => ({
          ...(await openImpExec(parts, {
            request,
            feature,
            paths,
            imp,
            caller: target?.caller,
          })),
          impId: imp.id,
          name: imp.name,
        }),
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
        open: (paths, _imp, dial) => {
          const feature = spec.network === 'ssh-agent' ? 'agent-forwarding' : 'reverse-forward';

          requireFeature(paths, feature);

          return openListener(dial, spec);
        },
      }),
    openAccept: (imp, listener, connection, kind) =>
      openStream({
        target: imp,
        kind,
        open: (_paths, _imp, dial) => openAccept(dial, listener, connection),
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
      // a follow reads again each time it reopens a stream, so a credential that went ends it
      await requireLiveCaller(context.db, target.caller, context.now());

      const imp = await lock.findImp(target);

      if (imp.kind === 'builder') {
        throw buildBuilderError(formatImpRef(imp));
      }

      if (imp.state !== 'running' || lock.isLocked(imp.id)) {
        return { imp, dial: null };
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

    recordActivity: async (reference) => {
      const ref = parseImpRef(reference);
      const imp = ref === null ? undefined : await readImpByRef(context.db, ref);

      if (imp !== undefined) {
        await updateImpActivity(context.db, imp.id, new Date(context.now()));
      }
    },

    recordRequest: (impId) => updateImpRequest(context.db, impId, new Date(context.now())),

    requireRunning,

    trySleepImp: makeLockFreeSleep<LockedImp | undefined>(
      lock.tryWithImpId,
      (imp, reason, policy) =>
        imp !== undefined && isSleepAllowed(imp, policy)
          ? sleepIfRunning(imp, reason, buildYoungGuestWait(imp.id, policy))
          : Promise.resolve<SleepOutcome>('skipped'),
    ),

    sleepAllImps: async () => {
      ops.stopVmStarts();

      const imps = await listImps(context.db);

      await Promise.all(
        imps.map((imp) =>
          lock
            .withImpId(imp.id, (fresh) => sleepIfRunning(fresh, 'impd is stopping'))
            .catch((error: unknown) => {
              if (!isMovingError(error)) {
                throw error;
              }
            }),
        ),
      );
    },

    sweepSessionLogs: async () => {
      const imps = await listImps(context.db);

      await context.sessionLogs.sweep(imps.map((imp) => findSessionLogImp(context, imp)));
    },

    restoreNetwork: () => restoreNetworkEarly(context),

    reconcileImps: makeReconcileImps(parts),
    rebuildPoolCharges: makeRebuildPoolCharges(context),

    waitForLifecycle: () => lock.waitForAll(),
    isImpBusy: (id) => lock.isLocked(id),
    countLockQueue: (id) => lock.countQueued(id),
    isWaitingForYoungGuest: (id) => youngGuestWaits.has(id),

    tryWhileRunning: async (id, action) => {
      const result = await lock.tryWithImpId(id, async (imp) => {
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

// the imp as found, read again by its ID under the lock, with the caller and the approved placement
// the call named
function buildLockTarget(found: Readonly<ImpRecord>, named: Readonly<ImpTarget>): ImpTarget {
  return {
    kind: 'resolved',
    imp: found,
    ...(named.caller !== undefined && { caller: named.caller }),
    ...(named.approved !== undefined && { approved: named.approved }),
  };
}

async function readNotAwakeError(context: ImpHost, imp: ImpRecord): Promise<Error> {
  const error = buildInvalidStateError(imp.state, ['running'], 'attach without a wake to');

  if (imp.state === 'creating') {
    return error;
  }

  const coldBoots = await listColdBoots(context.db, imp.id);

  return new ImpdError('INVALID_STATE', {
    message: error.message,
    data: { state: imp.state, allowed: ['running'], coldBoots },
  });
}

function updateInner(context: ImpGuest, impId: string, inner: InnerStatus | undefined): void {
  if (inner === undefined) {
    context.inners.forget(impId);

    return;
  }

  context.inners.record(impId, inner);
}
