import { formatImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import { match } from 'ts-pattern';
import type { Caller } from '../../../api/types';
import type { Transactions } from '../../../core/tables/create-transactions';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Ask } from '../../../core/write-imp/ask';
import type { Imp } from '../../../core/write-imp/imp';
import type { ProgramEvent, ProgramStart } from '../../../services/programs/types';
import type { GuestListener, GuestStream, GuestTarget, ListenSpec, LoginDeps } from '../types';

interface StubExec {
  readonly caller: Caller;
  readonly start: ProgramStart;

  // empty for a start that names no command
  readonly argv: readonly string[];
  readonly env: readonly string[];
  readonly stdin: readonly string[];
  readonly resizes: readonly string[];
  readonly signals: readonly number[];
  readonly emit: (event: ProgramEvent | null) => void;
}

interface StubDial {
  readonly caller: Caller;
  readonly target: GuestTarget;
  readonly input: readonly string[];
}

interface StubListener {
  readonly id: string;
  readonly spec: ListenSpec;
  readonly connect: (id: number) => void;
  readonly end: () => void;
  readonly state: { closed: boolean };
}

interface StubAccept {
  readonly by: Ask['by'];
  readonly listener: string;
  readonly id: number;
  readonly input: readonly string[];
  readonly send: (data: string) => void;
  readonly sendEof: () => void;
  readonly state: { closed: boolean; ended: boolean };
}

// a refusal is answered, and any other error is thrown
type StubFailure = Refused | Error | null;

type StubGuestCalls = Pick<
  LoginDeps,
  | 'readImp'
  | 'checkStoredImp'
  | 'openGuest'
  | 'openProgram'
  | 'openDial'
  | 'openListener'
  | 'openAccept'
>;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

type GuestEvent =
  ReturnType<GuestStream['events']> extends AsyncGenerator<infer Event> ? Event : never;

// The imps and guests behind an SSH login. Each open runs its check in a transaction, as the core
// does.
export function buildStubSshBackend(transactions: Pick<Transactions, 'transact'>) {
  const imps = new Map<string, Imp>();

  const execs: StubExec[] = [];
  const dials: StubDial[] = [];
  const wakes: Caller[] = [];
  const listeners: StubListener[] = [];
  const accepts: StubAccept[] = [];
  const tracker = buildUseCounter();
  const activity: string[] = [];

  const stub: {
    lookups: number;
    findError: Error | null;
    wakeError: StubFailure;
    execError: StubFailure;
    dialError: StubFailure;
    listenError: StubFailure;
    wokeMs: number | null;
    listenCalls: number;
    listenGate: Promise<void> | null;
    stdinGate: Promise<void> | null;
    onExec: ((exec: StubExec) => void) | null;
  } = {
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

  const checkOpen = async (
    ask: Pick<Ask, 'id' | 'by'>,
    failure: StubFailure,
  ): Promise<Imp | Refused> => {
    if (failure instanceof Error) {
      throw failure;
    }

    const imp = imps.get(ask.id);

    if (imp === undefined) {
      return buildRefused('NOT_FOUND', `imp ${ask.id} not found`, { kind: 'imp', name: ask.id });
    }

    const by = ask.by;
    const refused = by === 'impd' ? null : await transactions.transact((trx) => by(trx, imp));

    return failure ?? refused ?? imp;
  };

  const openGuest: LoginDeps['openGuest'] = async (caller, ask, use) => {
    if (use.countAs !== null) {
      wakes.push(caller);
    }

    const imp = await checkOpen(ask, stub.wakeError);

    if (isRefused(imp)) {
      return imp;
    }

    if (use.countAs !== null && ask.signal?.aborted !== true) {
      const release = tracker.open(imp.id, use.countAs);

      activity.push(imp.name);

      ask.signal?.addEventListener(
        'abort',
        () => {
          release();

          activity.push(imp.name);
        },
        { once: true },
      );
    }

    return { vmID: imp.vmID, wokeMs: stub.wokeMs };
  };

  const openProgram: LoginDeps['openProgram'] = async (caller, id, by, opening) => {
    const imp = await checkOpen({ id, by }, stub.execError);

    if (isRefused(imp)) {
      return imp;
    }

    const release = tracker.open(imp.id, 'exec');
    const use = { isOpen: true };
    const queue = createEventQueue<ProgramEvent>();
    const stdin: string[] = [];
    const resizes: string[] = [];
    const signals: number[] = [];

    const exec: StubExec = {
      caller,
      start: opening.start,
      argv: collectArgv(opening.start),
      env: collectEnv(opening.start),
      stdin,
      resizes,
      signals,
      emit: queue.emit,
    };

    execs.push(exec);
    stub.onExec?.(exec);

    return {
      impID: imp.id,
      name: imp.name,
      pid: 42,
      session: null,
      created: false,
      groupKill: false,
      output: null,
      writeStdin: (data) => {
        stdin.push(decoder.decode(data));
      },
      stdinDrained: () => stub.stdinGate ?? Promise.resolve(),
      closeStdin: () => {
        stdin.push('<eof>');
      },
      resize: (cols, rows) => {
        resizes.push(`${String(cols)}x${String(rows)}`);
      },
      sendSignal: (signal) => {
        signals.push(signal);
      },
      events: () => readEvents(queue.next),
      close: () => {
        if (use.isOpen) {
          use.isOpen = false;

          activity.push(imp.name);

          release();
        }

        queue.emit(null);
      },
    };
  };

  const openDial: LoginDeps['openDial'] = async (caller, ask, target) => {
    const imp = await checkOpen(ask, stub.dialError);

    if (isRefused(imp)) {
      return imp;
    }

    const release = tracker.open(imp.id, 'ssh');
    const queue = createEventQueue<GuestEvent>();
    const input: string[] = [];

    dials.push({ caller, target, input });

    return {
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
  };

  const openListener: LoginDeps['openListener'] = async (_caller, ask, spec) => {
    stub.listenCalls += 1;

    await stub.listenGate;

    const imp = await checkOpen(ask, stub.listenError);

    if (isRefused(imp)) {
      return imp;
    }

    const queue = createEventQueue<number>();
    const id = `stub${String(listeners.length + 1)}`;
    const state = { closed: false };

    listeners.push({
      id,
      spec,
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

        queue.emit(null);
      },
    };

    return listener;
  };

  const openAccept: LoginDeps['openAccept'] = async (_caller, ask, client) => {
    const imp = await checkOpen(ask, null);

    if (isRefused(imp)) {
      return imp;
    }

    const release = tracker.open(imp.id, 'ssh');
    const queue = createEventQueue<GuestEvent>();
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

    accepts.push({
      by: ask.by,
      listener: client.listenerID,
      id: client.id,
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

    return {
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
  };

  const backend: StubGuestCalls = {
    readImp: (ref) => {
      stub.lookups += 1;

      return stub.findError === null
        ? Promise.resolve([...imps.values()].find((imp) => isNamedBy(imp, ref)) ?? null)
        : Promise.reject(stub.findError);
    },
    checkStoredImp: async (id, by) => {
      const checked = await checkOpen({ id, by }, null);

      return isRefused(checked) ? checked : null;
    },
    openGuest,
    openProgram,
    openDial,
    openListener,
    openAccept,
  };

  return {
    backend,
    stub,
    activity,
    execs,
    dials,
    listeners,
    accepts,
    tracker,

    // the caller of each open that counts as a login
    wakes,

    // replaces the imp's earlier record, as a change of its name or project does
    putImp: (imp: Imp): void => {
      imps.set(imp.id, imp);
    },
    removeImp: (id: string): void => {
      imps.delete(id);
    },
  };
}

interface OpenUse {
  readonly impID: string;
  readonly kind: 'exec' | 'ssh';
}

function buildUseCounter() {
  const uses = new Set<OpenUse>();

  return {
    open: (impID: string, kind: OpenUse['kind']) => {
      const use: OpenUse = { impID, kind };

      uses.add(use);

      return () => {
        uses.delete(use);
      };
    },

    // every kind when the test names none
    count: (impID: string, kind?: OpenUse['kind']) =>
      [...uses].filter((use) => use.impID === impID && (kind ?? use.kind) === use.kind).length,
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

function collectArgv(start: ProgramStart): readonly string[] {
  return 'argv' in start.request ? start.request.argv : [];
}

function collectEnv(start: ProgramStart): readonly string[] {
  return 'env' in start.request ? (start.request.env ?? []) : [];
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

function isNamedBy(imp: Imp, ref: ImpRef): boolean {
  return match(ref)
    .with({ kind: 'id' }, (byID) => imp.id === byID.id)
    .with({ kind: 'name' }, (byName) => formatImpRef(imp) === formatImpRef(byName))
    .exhaustive();
}
