import { formatImpRef } from '@impz/api';
import type { SshBackend } from '../../features/ssh/types';
import { buildActivityTracker } from '../../imps/imps/activity-tracker';
import type { ConnectionKind } from '../../imps/imps/activity-tracker';
import type { ImpRuntime } from '../../imps/imps/imp-runtime';
import type { AuditActor } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import type { DialEvent, DialStream, DialTarget } from '../../vm/agent-client/dial-stream';
import type { AgentExecRequest, ExecEvent } from '../../vm/agent-client/exec-stream';
import type { GuestListener, ListenSpec } from '../../vm/agent-client/open-listener';
import type { OpenedExec } from '../../vm/guest-channels/exec-session';

interface StubExec {
  readonly request: AgentExecRequest;
  readonly feature: string | undefined;
  readonly stdin: readonly string[];
  readonly resizes: readonly string[];
  readonly signals: readonly number[];
  readonly emit: (event: ExecEvent | null) => void;
}

interface StubDial {
  readonly target: DialTarget;
  readonly kind: ConnectionKind;
  readonly input: readonly string[];
}

interface StubListener {
  readonly id: string;
  readonly spec: ListenSpec;
  readonly kind: ConnectionKind | null;
  readonly connect: (id: number) => void;
  readonly end: () => void;
  readonly state: { closed: boolean };
}

interface StubAccept {
  readonly listener: string;
  readonly id: number;
  readonly kind: ConnectionKind;
  readonly input: readonly string[];
  readonly send: (data: string) => void;
  readonly sendEof: () => void;
  readonly state: { closed: boolean; ended: boolean };
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function buildStubSshBackend() {
  const imps = new Map<string, ImpRecord>();

  const execs: StubExec[] = [];
  const dials: StubDial[] = [];
  const wakeTargets: ImpTarget[] = [];
  const dialImps: (ImpTarget | undefined)[] = [];
  const listeners: StubListener[] = [];
  const accepts: StubAccept[] = [];
  const acceptTargets: ImpTarget[] = [];
  const tracker = buildActivityTracker();
  const actors: AuditActor[] = [];
  const activity: string[] = [];

  const stub: {
    wakes: number;
    lookups: number;
    findError: Error | null;
    wakeError: Error | null;
    execError: Error | null;
    dialError: Error | null;
    listenError: Error | null;
    wokeMs: number | null;
    listenCalls: number;
    listenGate: Promise<void> | null;
    stdinGate: Promise<void> | null;
    onExec: ((exec: StubExec) => void) | null;
  } = {
    wakes: 0,
    lookups: 0,
    findError: null,
    wakeError: null,
    execError: null,
    dialError: null,
    listenError: null,
    wokeMs: null,
    listenCalls: 0,
    listenGate: null,
    stdinGate: null,
    onExec: null,
  };

  // a reference is the imp's name or its ID
  const findImp = (reference: string): ImpRecord | undefined =>
    imps.get(reference) ?? [...imps.values()].find((imp) => imp.id === reference);

  const removeImp = (id: string): void => {
    for (const [reference, held] of imps) {
      if (held.id === id) {
        imps.delete(reference);
      }
    }
  };

  const countStream = (name: string, kind: ConnectionKind | null): (() => void) => {
    const imp = findImp(name);

    if (imp === undefined) {
      throw buildNotFoundError('imp', name);
    }

    return kind === null ? () => {} : tracker.open(imp.id, kind);
  };

  const openExec = async (
    name: string,
    request: AgentExecRequest,
    feature: string | undefined,
    caller?:
      | Readonly<{ actor: AuditActor; requireAccess: () => Promise<void> }>
      | Readonly<ImpTarget>,
  ): Promise<OpenedExec> => {
    if (caller !== undefined && 'requireAccess' in caller) {
      actors.push(caller.actor);

      await caller.requireAccess();
    }

    if (stub.execError !== null) {
      throw stub.execError;
    }

    const release = countStream(name, 'exec');
    let finished = false;
    const queue = createEventQueue<ExecEvent>();
    const stdin: string[] = [];
    const resizes: string[] = [];
    const signals: number[] = [];
    const exec: StubExec = { request, feature, stdin, resizes, signals, emit: queue.emit };

    execs.push(exec);
    stub.onExec?.(exec);

    await Promise.resolve();

    return {
      impId: findImp(name)?.id ?? '',
      name: findImp(name)?.name ?? name,
      pid: 42,
      session: null,
      created: false,
      groupKill: false,
      output: null,
      writeStdin: (data: Uint8Array) => {
        stdin.push(decoder.decode(data));
      },
      stdinDrained: () => stub.stdinGate ?? Promise.resolve(),
      closeStdin: () => {
        stdin.push('<eof>');
      },
      resize: (cols: number, rows: number) => {
        resizes.push(`${String(cols)}x${String(rows)}`);
      },
      sendSignal: (signal: number) => {
        signals.push(signal);
      },
      events: () => readEvents(queue.next),
      close: () => {
        if (!finished) {
          finished = true;

          activity.push(findImp(name)?.name ?? name);

          release();
        }

        queue.emit(null);
      },
    };
  };

  const openDial: ImpRuntime['openDial'] = async (name, target, kind, imp) => {
    if (stub.dialError !== null) {
      throw stub.dialError;
    }

    const streamKey = imp?.kind === 'resolved' ? imp.imp.id : name;
    const release = countStream(streamKey, kind);
    const queue = createEventQueue<DialEvent>();
    const input: string[] = [];

    dials.push({ target, kind, input });
    dialImps.push(imp);

    const stream: DialStream = {
      write: (data) => {
        input.push(decoder.decode(data));
      },
      drained: () => Promise.resolve(),
      end: () => {
        queue.emit({ type: 'data', data: encoder.encode(`got ${input.join('')}`) });
        queue.emit({ type: 'eof' });
        queue.emit(null);
      },
      events: () => readEvents(queue.next),
      close: () => {
        release();

        queue.emit(null);
      },
    };

    await Promise.resolve();

    return stream;
  };

  const openListener: ImpRuntime['openListener'] = async (name, spec, kind, imp) => {
    stub.listenCalls += 1;

    await stub.listenGate;

    if (stub.listenError !== null) {
      throw stub.listenError;
    }

    const streamKey = imp?.kind === 'resolved' ? imp.imp.id : name;
    const release = countStream(streamKey, kind);
    const queue = createEventQueue<number>();
    const id = `stub${String(listeners.length + 1)}`;
    const state = { closed: false };

    listeners.push({
      id,
      spec,
      kind,
      connect: queue.emit,
      end: () => {
        queue.emit(null);
      },
      state,
    });

    const listener: GuestListener = {
      path: readStubPath(spec, id),
      port: spec.network === 'tcp' ? spec.port || 40_000 + listeners.length : null,
      id,
      connections: () => readEvents(queue.next),
      close: () => {
        state.closed = true;

        release();

        queue.emit(null);
      },
    };

    return listener;
  };

  const openAccept: ImpRuntime['openAccept'] = async (target, listener, id, kind) => {
    const name = target.kind === 'resolved' ? target.imp.id : target.name;
    const release = countStream(name, kind);
    const queue = createEventQueue<DialEvent>();
    const input: string[] = [];
    const state = { closed: false, ended: false };
    const halves = { isClientDone: false, isGuestDone: false };

    // the agent ends a relay once neither side will send more
    const stopWhenDone = (): void => {
      if (halves.isClientDone && halves.isGuestDone) {
        state.ended = true;

        queue.emit(null);
      }
    };

    acceptTargets.push(target);

    accepts.push({
      listener,
      id,
      kind,
      input,
      send: (data) => {
        queue.emit({ type: 'data', data: encoder.encode(data) });
      },
      sendEof: () => {
        halves.isGuestDone = true;

        queue.emit({ type: 'eof' });

        stopWhenDone();
      },
      state,
    });

    const stream: DialStream = {
      write: (data) => {
        input.push(decoder.decode(data));
      },
      drained: () => Promise.resolve(),

      end: () => {
        halves.isClientDone = true;

        input.push('<eof>');

        stopWhenDone();
      },
      events: () => readEvents(queue.next),
      close: () => {
        state.closed = true;
        state.ended = true;

        release();

        queue.emit(null);
      },
    };

    await Promise.resolve();

    return stream;
  };

  const backend: Pick<SshBackend, 'readImp' | 'openExec'> &
    Pick<ImpRuntime, 'openGuest' | 'openExec' | 'openDial' | 'openListener' | 'openAccept'> = {
    readImp: (name) => {
      stub.lookups += 1;

      if (stub.findError !== null) {
        return Promise.reject(stub.findError);
      }

      return Promise.resolve(findImp(name));
    },

    openGuest: (target, options) => {
      const name = target.kind === 'resolved' ? target.imp.id : target.name;

      stub.wakes += 1;

      wakeTargets.push(target);

      if (stub.wakeError !== null) {
        return Promise.reject(stub.wakeError);
      }

      const imp = findImp(name);

      if (imp === undefined) {
        return Promise.reject(buildNotFoundError('imp', name));
      }

      const kind = options?.countAs ?? null;
      const release = kind === null ? undefined : tracker.open(imp.id, kind);
      let open = kind !== null;

      if (open) {
        activity.push(imp.name);
      }

      const end = () => {
        if (open) {
          open = false;
          release?.();
          activity.push(imp.name);
        }
      };

      options?.signal?.addEventListener('abort', end, { once: true });

      return Promise.resolve({ imp, wokeMs: stub.wokeMs, end, available: true });
    },
    openExec,
    openDial,
    openListener,
    openAccept,
  };

  return {
    backend,
    stub,
    actors,
    activity,
    execs,
    dials,
    wakeTargets,
    dialImps,
    listeners,
    accepts,
    acceptTargets,
    tracker,

    removeImp,

    // replaces the imp's earlier record, as a change of its name or project does
    putImp: (imp: ImpRecord): void => {
      removeImp(imp.id);

      imps.set(formatImpRef(imp), imp);
    },
  };
}

interface EventQueue<T> {
  readonly emit: (event: T | null) => void;
  readonly next: () => Promise<T | null>;
}

function createEventQueue<T>(): EventQueue<T> {
  const events: (T | null)[] = [];
  const waiter: { wake: (() => void) | null } = { wake: null };

  return {
    emit: (event) => {
      events.push(event);
      waiter.wake?.();
    },
    next: async () => {
      while (events.length === 0) {
        await new Promise<void>((resolve) => {
          waiter.wake = resolve;
        });
      }

      return events.shift() ?? null;
    },
  };
}

async function* readEvents<T>(next: () => Promise<T | null>): AsyncGenerator<T, void, undefined> {
  for (;;) {
    const event = await next();

    if (event === null) {
      return;
    }

    yield event;
  }
}

function readStubPath(spec: ListenSpec, id: string): string | null {
  if (spec.network === 'ssh-agent') {
    return `/run/imp/ssh-agent/${id}/agent.sock`;
  }

  return spec.network === 'unix' ? (spec.path ?? `/run/imp/forward/${id}/sock`) : null;
}
