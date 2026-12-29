import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';

interface Guest {
  readonly id: string;
  readonly vmId: string | null;
  readonly state: string;
}

interface ProgramStream {
  readonly created: boolean;
  readonly session: string | null;
  readonly ended: Promise<void>;
  readonly close: () => void;
}

interface ProgramUse<Imp> {
  readonly imp: Imp;
  readonly end: () => void;
}

interface ProgramRequest<Imp, Stream> {
  readonly target: {
    readonly openGuest: (
      previous: Imp | undefined,
      mode: 'wake' | 'wait',
    ) => Promise<ProgramUse<Imp>>;
    readonly withGuest: <Result>(
      guest: Imp,
      run: (held: Imp) => Promise<Result>,
    ) => Promise<Result>;
  };
  readonly kind: 'program' | 'session' | 'attach';
  readonly session: string | undefined;
  readonly wakes: boolean;
  readonly setUp: 'skip' | 'optional' | 'required';
  readonly signal: AbortSignal | undefined;
  readonly env: readonly string[];
  readonly checkGuest?: (guest: Imp) => void;
  readonly open: (
    guest: Imp,
    env: readonly string[],
    signal: AbortSignal | undefined,
  ) => Promise<Stream>;
  readonly beforeStart?: (
    guest: Imp,
    signal: AbortSignal | undefined,
  ) => Promise<(stream: Stream, signal: AbortSignal | undefined) => Promise<void>>;
}

interface SetUp<Imp> {
  readonly prepare: (
    guest: Imp,
    env: readonly string[],
    required: boolean,
    signal: AbortSignal | undefined,
  ) => Promise<{ readonly vmId: string | null; readonly env: readonly string[] } | Error>;
  readonly startTimer: (fire: () => void, durationMs: number) => () => void;
  readonly refuseTimeout: (durationMs: number) => Error;
  readonly refuseEarlierBoot: () => Error;
}

interface ProgramDeps<Imp> {
  readonly readCurrent: (id: string) => Promise<Guest | undefined>;
  readonly logFailure: (guest: Imp, stage: 'set-up' | 'session listener', error: unknown) => void;
  readonly refuseOpenTimeout: (guest: Imp, durationMs: number) => Error;
  readonly withSession: <Result>(
    key: string,
    run: () => Promise<Result>,
    signal: AbortSignal | undefined,
  ) => Promise<Result>;
}

const SET_UP_TIMEOUT_MS = 10_000;
const OPEN_TIMEOUT_MS = 10_000;

export function createPrograms<Imp extends Guest, Stream extends ProgramStream>(
  deps: ProgramDeps<Imp>,
) {
  let setUp: SetUp<Imp> | undefined;
  let hasOpened = false;
  const listeners: ((guest: Imp, stream: Stream) => void)[] = [];

  const addSetUp = (prepared: SetUp<Imp>): void => {
    invariant(
      setUp === undefined && !hasOpened,
      'Program set-up must be registered once before use',
    );

    setUp = prepared;
  };

  const onSessionOpened = (listener: (guest: Imp, stream: Stream) => void): void => {
    invariant(!hasOpened, 'Session listeners must be registered before use');

    listeners.push(listener);
  };

  const tellSessionOpened = (guest: Imp, stream: Stream): void => {
    if (!stream.created || stream.session === null) {
      return;
    }

    for (const listener of listeners) {
      try {
        listener(guest, stream);
      } catch (error) {
        deps.logFailure(guest, 'session listener', error);
      }
    }
  };

  const prepareEnv = async (guest: Imp, request: ProgramRequest<Imp, Stream>) => {
    if (request.kind === 'attach' || request.setUp === 'skip') {
      return request.env;
    }

    const required = request.setUp === 'required';
    const setup = setUp;

    invariant(setup, 'Program set-up was not registered');

    try {
      const prepared = required
        ? await runWithDeadline(
            {
              caller: request.signal,
              startTimer: setup.startTimer,
              durationMs: SET_UP_TIMEOUT_MS,
              refuse: setup.refuseTimeout,
            },
            (signal) => setup.prepare(guest, request.env, true, signal),
          )
        : await setup.prepare(guest, request.env, false, request.signal);

      if (prepared instanceof Error) {
        throw prepared;
      }

      if (required && prepared.vmId !== guest.vmId) {
        throw setup.refuseEarlierBoot();
      }

      return prepared.env;
    } catch (error) {
      request.signal?.throwIfAborted();

      if (required) {
        throw error;
      }

      deps.logFailure(guest, 'set-up', error);

      return request.env;
    }
  };

  const start = async (
    guest: Imp,
    request: ProgramRequest<Imp, Stream>,
    env: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<Stream> => {
    signal?.throwIfAborted();

    const afterStart = await request.beforeStart?.(guest, signal);

    if (request.kind !== 'attach' && request.setUp === 'required') {
      const setup = setUp;

      invariant(setup);

      const current = await deps.readCurrent(guest.id);

      if (!isSameBoot(guest, current)) {
        throw setup.refuseEarlierBoot();
      }
    }

    signal?.throwIfAborted();

    const stream = await request.open(guest, env, signal);

    try {
      signal?.throwIfAborted();

      await afterStart?.(stream, signal);

      signal?.throwIfAborted();

      if (request.kind === 'session') {
        tellSessionOpened(guest, stream);
      }

      return stream;
    } catch (error) {
      stream.close();
      throw error;
    }
  };

  const openOn = async (guest: Imp, request: ProgramRequest<Imp, Stream>): Promise<Stream> => {
    request.signal?.throwIfAborted();

    const env = await prepareEnv(guest, request);

    if (request.kind === 'attach' || request.setUp !== 'required') {
      return start(guest, request, env, request.signal);
    }

    const setup = setUp;

    invariant(setup);

    return runWithDeadline(
      {
        caller: request.signal,
        startTimer: setup.startTimer,
        durationMs: OPEN_TIMEOUT_MS,
        refuse: (durationMs) => deps.refuseOpenTimeout(guest, durationMs),
      },
      (signal) => start(guest, request, env, signal),
    );
  };

  const openProgram = async (request: ProgramRequest<Imp, Stream>) => {
    hasOpened = true;

    let previous: Imp | undefined;
    const requiresSetUp = request.setUp === 'required';
    const wakes = request.wakes && !(request.kind === 'attach' && requiresSetUp);
    const mode = wakes ? 'wake' : 'wait';

    for (;;) {
      const use = await request.target.openGuest(previous, mode);

      const guest = use.imp;
      const signal = request.signal;

      try {
        signal?.throwIfAborted();
        request.checkGuest?.(guest);

        const open = () =>
          request.kind !== 'attach' && requiresSetUp
            ? request.target.withGuest(guest, (held) =>
                isSameBoot(guest, held) ? openOn(held, request) : Promise.resolve(null),
              )
            : openOn(guest, request);

        const stream =
          request.session === undefined
            ? await open()
            : await deps.withSession(JSON.stringify([guest.id, request.session]), open, signal);

        if (stream === null) {
          use.end();

          previous = guest;
          continue;
        }

        if (signal?.aborted === true) {
          stream.close();
          signal.throwIfAborted();
        }

        return { guest, stream: bindUse(stream, use.end, signal) };
      } catch (error) {
        use.end();
        throw error;
      }
    }
  };

  return { name: 'programs' as const, openProgram, addSetUp, onSessionOpened };
}

interface Deadline {
  readonly caller: AbortSignal | undefined;
  readonly startTimer: SetUp<Guest>['startTimer'];
  readonly durationMs: number;
  readonly refuse: (durationMs: number) => Error;
}

async function runWithDeadline<Result>(
  options: Deadline,
  run: (signal: AbortSignal) => Promise<Result>,
): Promise<Result> {
  const deadline = new AbortController();

  const caller = options.caller;

  const signal =
    caller === undefined ? deadline.signal : AbortSignal.any([caller, deadline.signal]);

  const interrupted = Promise.withResolvers<never>();

  const cancel = () => {
    interrupted.reject(signal.reason);
  };

  const stopTimer = options.startTimer(() => {
    deadline.abort(options.refuse(options.durationMs));
  }, options.durationMs);

  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });

    return await Promise.race([run(signal), interrupted.promise]);
  } finally {
    stopTimer();

    signal.removeEventListener('abort', cancel);
  }
}

function isSameBoot(guest: Guest, current: Guest | undefined): boolean {
  return current?.state === 'running' && current.vmId === guest.vmId;
}

function bindUse<Stream extends ProgramStream>(
  stream: Stream,
  endUse: () => void,
  signal: AbortSignal | undefined,
): Stream {
  let finished = false;

  const release = () => {
    if (!finished) {
      finished = true;
      signal?.removeEventListener('abort', close);
      endUse();
    }
  };

  const close = () => {
    release();

    stream.close();
  };

  const waitForEnd = async () => {
    try {
      await stream.ended;
    } finally {
      release();
    }
  };

  signal?.addEventListener('abort', close, { once: true });
  ignoreRejection(waitForEnd(), 'the use is released even if the stream fails');

  return { ...stream, close };
}
