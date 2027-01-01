import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import type { ConnectedExecStream } from '../../vm/agent-client/exec-stream';
import { mergeEnv, parseEnvKey } from './merge-env';
import type { GuestSetUp, ProgramGuest, ProgramRequest } from './types';

interface SetUp {
  // the code of every refusal of a program that needs the set-up and can't have it
  readonly refusal: string;

  // what such a program is told on an imp that gets no set-up
  readonly whenNone: string;

  // null for an imp that gets none. A program that can do without starts after a refusal, so the one
  // that refuses logs why.
  readonly prepare: (
    guest: ProgramGuest,
    signal: AbortSignal,
  ) => Promise<GuestSetUp | Refused | null>;
  readonly startTimer: (fire: () => void, durationMs: number) => () => void;
}

interface ProgramDeps {
  readonly readImp: (id: ImpID) => Promise<Imp | null>;
  readonly logFailure: (imp: Imp, stage: 'set-up' | 'session listener', error: unknown) => void;
  readonly withSession: <Result>(
    key: string,
    run: () => Promise<Result>,
    signal: AbortSignal,
  ) => Promise<Result>;
}

type SessionListener = (imp: Imp, stream: ConnectedExecStream) => void;

const SET_UP_TIMEOUT_MS = 10_000;
const OPEN_TIMEOUT_MS = 10_000;
const REBOOTED = 'the imp booted again after the set-up of its guest; run the command again';

export function createPrograms(deps: ProgramDeps) {
  let setUp: SetUp | undefined;
  let hasOpened = false;
  const listeners: SessionListener[] = [];

  const addSetUp = (prepared: SetUp): void => {
    invariant(
      setUp === undefined && !hasOpened,
      'Program set-up must be registered once before use',
    );

    setUp = prepared;
  };

  const getSetUp = (): SetUp => {
    invariant(setUp, 'Program set-up was not registered');

    return setUp;
  };

  const buildSetUpRefusal = (message: string): Refused => buildRefused(getSetUp().refusal, message);

  const onSessionOpened = (listener: SessionListener): void => {
    invariant(!hasOpened, 'Session listeners must be registered before use');

    listeners.push(listener);
  };

  const tellSessionOpened = (imp: Imp, stream: ConnectedExecStream): void => {
    if (!stream.created || stream.session === null) {
      return;
    }

    for (const listener of listeners) {
      try {
        listener(imp, stream);
      } catch (error) {
        deps.logFailure(imp, 'session listener', error);
      }
    }
  };

  const prepareRequired = async (
    guest: ProgramGuest,
    request: ProgramRequest,
  ): Promise<readonly string[] | Refused> => {
    const setup = getSetUp();

    const prepared = await runWithDeadline(
      {
        caller: request.ask.signal,
        startTimer: setup.startTimer,
        durationMs: SET_UP_TIMEOUT_MS,
        refusal: buildSetUpRefusal(
          `the set-up of the guest did not finish within ${String(SET_UP_TIMEOUT_MS)} ms; run the command again`,
        ),
      },
      (signal) => setup.prepare(guest, signal),
    );

    if (isRefused(prepared)) {
      return prepared;
    }

    if (prepared === null) {
      return buildSetUpRefusal(setup.whenNone);
    }

    if (prepared.vmId !== guest.vmID) {
      return buildSetUpRefusal(REBOOTED);
    }

    const merged = mergeEnv(prepared.env, request.env);
    const replaced = prepared.env.find((entry) => !merged.includes(entry));

    return replaced === undefined
      ? merged
      : buildSetUpRefusal(
          `your variable ${parseEnvKey(replaced)} replaces one that the set-up gives; leave it out`,
        );
  };

  const prepareOptional = async (
    guest: ProgramGuest,
    request: ProgramRequest,
  ): Promise<readonly string[]> => {
    try {
      const prepared = await getSetUp().prepare(guest, request.ask.signal);

      return prepared === null || isRefused(prepared)
        ? request.env
        : mergeEnv(prepared.env, request.env);
    } catch (error) {
      request.ask.signal.throwIfAborted();
      deps.logFailure(guest.imp, 'set-up', error);

      return request.env;
    }
  };

  const start = async (
    guest: ProgramGuest,
    request: ProgramRequest,
    env: readonly string[],
    signal: AbortSignal,
  ): Promise<ConnectedExecStream | Refused> => {
    signal.throwIfAborted();

    const afterStart = await request.beforeStart?.(guest, signal);

    if (isRefused(afterStart)) {
      return afterStart;
    }

    if (isPrepared(request)) {
      const current = await deps.readImp(guest.imp.id);

      if (!isSameBoot(guest.vmID, current)) {
        return buildSetUpRefusal(REBOOTED);
      }
    }

    signal.throwIfAborted();

    const stream = await request.open(guest, env, signal);

    if (isRefused(stream)) {
      return stream;
    }

    // the session runs on in the guest even when a step below fails
    if (request.kind === 'session') {
      tellSessionOpened(guest.imp, stream);
    }

    try {
      signal.throwIfAborted();

      const refusal = await afterStart?.(stream, signal);

      signal.throwIfAborted();

      if (isRefused(refusal)) {
        stream.close();

        return refusal;
      }

      return stream;
    } catch (error) {
      stream.close();
      throw error;
    }
  };

  const openPlain = async (
    guest: ProgramGuest,
    request: ProgramRequest,
  ): Promise<ConnectedExecStream | Refused> => {
    const signal = request.ask.signal;

    signal.throwIfAborted();

    const needsNone = request.kind === 'attach' || request.setUp === 'skip';
    const env = needsNone ? request.env : await prepareOptional(guest, request);

    return start(guest, request, env, signal);
  };

  const openPrepared = async (
    guest: ProgramGuest,
    request: ProgramRequest,
  ): Promise<ConnectedExecStream | Refused> => {
    const caller = request.ask.signal;

    caller.throwIfAborted();

    const env = await prepareRequired(guest, request);

    if (isRefused(env)) {
      return env;
    }

    return runWithDeadline(
      {
        caller,
        startTimer: getSetUp().startTimer,
        durationMs: OPEN_TIMEOUT_MS,
        refusal: buildRefused(
          'BAD_GATEWAY',
          `${guest.imp.name}: exec did not open within ${String(OPEN_TIMEOUT_MS)} ms after setup`,
        ),
      },
      (signal) => start(guest, request, env, signal),
    );
  };

  // null when the guest slept or booted again before the program could start in it
  const openIn = (
    guest: ProgramGuest,
    request: ProgramRequest,
  ): Promise<ConnectedExecStream | Refused | null> => {
    const refusal = request.checkGuest?.(guest) ?? null;

    if (refusal !== null) {
      return Promise.resolve(refusal);
    }

    const open = () =>
      isPrepared(request)
        ? request.guests.withImp(request.ask, (vmID) =>
            vmID === guest.vmID ? openPrepared(guest, request) : Promise.resolve(null),
          )
        : openPlain(guest, request);

    return request.session === undefined
      ? open()
      : deps.withSession(JSON.stringify([guest.imp.id, request.session]), open, request.ask.signal);
  };

  const openProgram = async (
    request: ProgramRequest,
  ): Promise<{ readonly imp: Imp; readonly stream: ConnectedExecStream } | Refused> => {
    hasOpened = true;

    const ask = request.ask;
    const signal = ask.signal;
    const wakes = request.wakes && !(request.kind === 'attach' && request.setUp === 'required');
    const mode = wakes ? 'wake' : 'wait';

    for (;;) {
      const use = await request.guests.openGuest(ask, { countAs: 'exec', mode });

      if (isRefused(use)) {
        return use;
      }

      try {
        signal.throwIfAborted();

        const imp = await deps.readImp(ask.id);

        const stream =
          imp !== null && isSameBoot(use.vmID, imp)
            ? await openIn({ imp, vmID: use.vmID, dial: use.dial }, request)
            : null;

        if (imp === null || stream === null) {
          use.end();
          continue;
        }

        if (isRefused(stream)) {
          use.end();

          return stream;
        }

        if (signal.aborted) {
          stream.close();
          signal.throwIfAborted();
        }

        return { imp, stream: bindUse(stream, use.end, signal) };
      } catch (error) {
        use.end();
        throw error;
      }
    }
  };

  return { name: 'programs' as const, openProgram, addSetUp, buildSetUpRefusal, onSessionOpened };
}

interface Deadline {
  readonly caller: AbortSignal;
  readonly startTimer: SetUp['startTimer'];
  readonly durationMs: number;

  // the answer once the time is up
  readonly refusal: Refused;
}

async function runWithDeadline<Result>(
  options: Deadline,
  run: (signal: AbortSignal) => Promise<Result>,
): Promise<Result | Refused> {
  const deadline = new AbortController();

  const signal = AbortSignal.any([options.caller, deadline.signal]);
  const interrupted = Promise.withResolvers<never>();

  const cancel = () => {
    interrupted.reject(signal.reason);
  };

  const stopTimer = options.startTimer(() => {
    deadline.abort(new Error(options.refusal.message));
  }, options.durationMs);

  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });

    return await Promise.race([run(signal), interrupted.promise]);
  } catch (error) {
    if (deadline.signal.aborted && signal.reason === deadline.signal.reason) {
      return options.refusal;
    }

    throw error;
  } finally {
    stopTimer();

    signal.removeEventListener('abort', cancel);
  }
}

// a start that needs the set-up, so both must land in the same boot
function isPrepared(request: ProgramRequest): boolean {
  return request.kind !== 'attach' && request.setUp === 'required';
}

function isSameBoot(vmID: string, imp: Imp | null): boolean {
  return imp?.state === 'running' && imp.vmID === vmID;
}

function bindUse(
  stream: ConnectedExecStream,
  endUse: () => void,
  signal: AbortSignal,
): ConnectedExecStream {
  let finished = false;

  const release = () => {
    if (!finished) {
      finished = true;

      signal.removeEventListener('abort', close);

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

  signal.addEventListener('abort', close, { once: true });

  ignoreRejection(waitForEnd(), 'the use is released even if the stream fails');

  return { ...stream, close };
}
