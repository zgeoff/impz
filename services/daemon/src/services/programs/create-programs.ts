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
  readonly wakes: boolean;
  readonly setUp: 'skip' | 'optional' | 'required';
  readonly signal: AbortSignal | undefined;
  readonly env: readonly string[];
  readonly checkGuest?: (guest: Imp) => void;
  readonly open: (guest: Imp, env: readonly string[]) => Promise<Stream>;
  readonly beforeStart?: (guest: Imp) => Promise<(stream: Stream) => Promise<void>>;
  readonly checkAttach?: (guest: Imp, stream: Stream) => Promise<void>;
}

interface SetUp<Imp> {
  readonly prepare: (
    guest: Imp,
    env: readonly string[],
    required: boolean,
  ) => Promise<{ readonly vmId: string | null; readonly env: readonly string[] } | Error>;
  readonly refuseEarlierBoot: () => Error;
}

interface ProgramDeps<Imp> {
  readonly readCurrent: (id: string) => Promise<Guest | undefined>;
  readonly logFailure: (guest: Imp, stage: 'set-up' | 'session listener', error: unknown) => void;
}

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
      const prepared = await setup.prepare(guest, request.env, required);

      if (prepared instanceof Error) {
        throw prepared;
      }

      if (required && prepared.vmId !== guest.vmId) {
        throw setup.refuseEarlierBoot();
      }

      return prepared.env;
    } catch (error) {
      if (required) {
        throw error;
      }

      deps.logFailure(guest, 'set-up', error);

      return request.env;
    }
  };

  const openOn = async (guest: Imp, request: ProgramRequest<Imp, Stream>): Promise<Stream> => {
    request.signal?.throwIfAborted();

    const env = await prepareEnv(guest, request);
    const afterStart = await request.beforeStart?.(guest);

    if (request.kind !== 'attach' && request.setUp === 'required') {
      const setup = setUp;

      invariant(setup);

      const current = await deps.readCurrent(guest.id);

      if (!isSameBoot(guest, current)) {
        throw setup.refuseEarlierBoot();
      }
    }

    request.signal?.throwIfAborted();

    const stream = await request.open(guest, env);

    try {
      if (request.kind === 'attach') {
        await request.checkAttach?.(guest, stream);
      } else {
        await afterStart?.(stream);

        if (request.kind === 'session') {
          tellSessionOpened(guest, stream);
        }
      }

      return stream;
    } catch (error) {
      stream.close();
      throw error;
    }
  };

  const openProgram = async (request: ProgramRequest<Imp, Stream>) => {
    hasOpened = true;

    let previous: Imp | undefined;

    for (;;) {
      const mode = request.wakes ? 'wake' : 'wait';

      const use = await request.target.openGuest(previous, mode);

      const guest = use.imp;
      const signal = request.signal;

      try {
        signal?.throwIfAborted();
        request.checkGuest?.(guest);

        const stream =
          request.kind !== 'attach' && request.setUp === 'required'
            ? await request.target.withGuest(guest, (held) =>
                isSameBoot(guest, held) ? openOn(held, request) : Promise.resolve(null),
              )
            : await openOn(guest, request);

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
