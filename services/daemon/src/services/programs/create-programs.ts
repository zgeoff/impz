import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { ImpdError } from '../../platform/errors/impd-error';
import { mergeEnv, parseEnvKey } from './merge-env';
import type { GuestSetUp, ProgramRequest } from './types';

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

interface SetUp<Imp> {
  // the code of every refusal of a program that needs the set-up and can't have it
  readonly refusal: string;

  // what such a program is told on an imp that gets no set-up
  readonly whenNone: string;

  // null for an imp that gets none; a program that can do without starts after a refusal
  readonly prepare: (
    guest: Imp,
    signal: AbortSignal | undefined,
  ) => Promise<GuestSetUp | Refused | null>;
  readonly startTimer: (fire: () => void, durationMs: number) => () => void;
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
const REBOOTED = 'the imp booted again after the set-up of its guest; run the command again';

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

  const getSetUp = (): SetUp<Imp> => {
    invariant(setUp, 'Program set-up was not registered');

    return setUp;
  };

  const buildSetUpError = (message: string): Error =>
    new ImpdError(getSetUp().refusal, { message });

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

    const setup = getSetUp();

    if (request.setUp === 'required') {
      const prepared = await runWithDeadline(
        {
          caller: request.signal,
          startTimer: setup.startTimer,
          durationMs: SET_UP_TIMEOUT_MS,
          refuse: (durationMs) =>
            buildSetUpError(
              `the set-up of the guest did not finish within ${String(durationMs)} ms; run the command again`,
            ),
        },
        (signal) => setup.prepare(guest, signal),
      );

      if (prepared === null) {
        throw buildSetUpError(setup.whenNone);
      }

      if (isRefused(prepared)) {
        throw new ImpdError(prepared.code, { message: prepared.message, data: prepared.data });
      }

      if (prepared.vmId !== guest.vmId) {
        throw buildSetUpError(REBOOTED);
      }

      const replaced = findReplaced(prepared.env, request.env);

      if (replaced !== undefined) {
        throw buildSetUpError(
          `your variable ${replaced} replaces one that the set-up gives; leave it out`,
        );
      }

      return mergeEnv(prepared.env, request.env);
    }

    try {
      const prepared = await setup.prepare(guest, request.signal);

      return prepared === null || isRefused(prepared)
        ? request.env
        : mergeEnv(prepared.env, request.env);
    } catch (error) {
      request.signal?.throwIfAborted();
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
      const current = await deps.readCurrent(guest.id);

      if (!isSameBoot(guest, current)) {
        throw buildSetUpError(REBOOTED);
      }
    }

    signal?.throwIfAborted();

    const stream = await request.open(guest, env, signal);

    // the session runs on in the guest even when a step below fails
    if (request.kind === 'session') {
      tellSessionOpened(guest, stream);
    }

    try {
      signal?.throwIfAborted();

      await afterStart?.(stream, signal);

      signal?.throwIfAborted();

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

    return runWithDeadline(
      {
        caller: request.signal,
        startTimer: getSetUp().startTimer,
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

  return { name: 'programs' as const, openProgram, addSetUp, buildSetUpError, onSessionOpened };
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

// the name of a variable that the caller sets to another value than the set-up does
function findReplaced(given: readonly string[], asked: readonly string[]): string | undefined {
  const merged = new Set(mergeEnv(given, asked));

  const replaced = given.find((entry) => !merged.has(entry));

  return replaced === undefined ? undefined : parseEnvKey(replaced);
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
