# Running a program in a guest

How does a program start in a guest, with all that it needs, and how long does it keep the imp
awake?

A shell over SSH, a command from the API, a console and a file copy are one path: count a use, get a
running guest, open one stream, and let the use go when the stream ends. A program may also need the
guest set up first, and somebody may want to hear of a new session. This service owns that path. It
knows no credential, no log and no protocol of a client.

Two features use it: [commands](../features/commands.md) and [SSH](../features/ssh.md). The
[credential broker](../features/credential-broker.md) and [sessions](../features/sessions.md)
register with it.

## The call

```ts
const stream = await programs.openProgram(imp.id, by, {
  start: { kind: 'program', argv: ['bun', 'test'], env: [] },
  wakes: true,
  needsSetUp: false,
  signal,
});
// => { generation: null, ended, close, … }, or a refusal such as MOVING
```

```ts
// services/programs
export interface Programs extends Feature {
  readonly openProgram: (
    id: ImpID,
    by: Check,
    request: ProgramRequest,
  ) => Promise<ProgramStream | Refused>;

  // What a guest needs before a program starts. One part adds it, while the parts are made: a second
  // one throws, and so does one that comes after the start.
  readonly addSetUp: (setUp: SetUp) => void;

  // called in the same step as the open, while the guest still has the first output
  readonly onSessionOpened: (listener: (guest: Guest, stream: ProgramStream) => void) => void;
}

export interface SetUp {
  readonly refusal: string; // the code for a program that can't do without
  readonly prepare: (guest: Guest) => Promise<GuestSetUp | Refused | null>; // null: nothing to give
}

export interface GuestSetUp {
  readonly vmID: string; // good for this VM only
  readonly env: readonly string[];
}

export interface ProgramStart {
  readonly kind: 'program' | 'session' | 'attach' | 'copy' | 'agent';
  readonly argv: readonly string[];
  readonly env: readonly string[]; // the caller's, which win over those of the set-up
  // …user, folder, terminal, session name, kill grace, dropped capability, output offset
}

export interface ProgramStream extends Bytes {
  // the run of the named session that this stream belongs to; null for a plain program
  readonly generation: string | null;
  readonly ended: Promise<void>;
}

export interface ProgramRequest {
  readonly start: ProgramStart;
  readonly wakes: boolean; // only an attach may say false
  readonly needsSetUp: boolean;
  readonly signal: Stop;
}

export interface ProgramNeeds {
  readonly imps: Pick<Imps, 'openGuest' | 'withImp' | 'writeImp'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly now: () => number;

  // the guest agent's protocol, from the drivers; 10 s to open, then it throws
  readonly openStream: (
    dial: Guest['dial'],
    start: ProgramStart,
  ) => Promise<ProgramStream | Refused>;
}
```

## Opening one

```ts
const openProgram = async (
  id: ImpID,
  by: Check,
  request: ProgramRequest,
): Promise<ProgramStream | Refused> => {
  const ask = { id, by, signal: request.signal };
  const mode = request.wakes ? 'wake' : 'wait';

  // counted before any wait, and outside the turn below: inside it, a wake would throw
  const use = await needs.imps.openGuest(ask, { countAs: 'exec', mode });

  if (isRefused(use)) {
    return use;
  }

  const stream = await (
    request.needsSetUp ? openPrepared(ask, request.start) : openPlain(use, request.start)
  ).catch((error: unknown) => {
    use.end();
    throw error;
  });

  if (isRefused(stream)) {
    use.end();

    return stream;
  }

  if (stream.generation !== null) {
    tellSessionOpened(use, stream);
  }

  void stream.ended.finally(async () => {
    use.end();
    await stampActivity(id);
  });

  return stream;
};

const openPlain = async (guest: Guest, start: ProgramStart) => {
  const setUp = await prepareOrLog(guest); // null when it fails: the program starts without

  return needs.openStream(guest.dial, { ...start, env: [...(setUp?.env ?? []), ...start.env] });
};

// a refusal is no error: a claimed imp has nobody to keep awake
const stampActivity = (id: ImpID) =>
  needs.transact((trx) =>
    needs.imps.writeImp(trx, { id, by: 'impd' }, { lastActiveAtMs: needs.now() }),
  );
```

Two programs in a running imp never wait for each other: `openPlain` takes no turn.

## Hard case: a program that can't do without the set-up

With `needsSetUp` the program starts only if the set-up and the program land in one boot. So it
takes the turn, and gives it back as soon as the stream is open.

```ts
const openPrepared = (ask: Ask, start: ProgramStart) =>
  needs.imps.withImp(ask, async (held): Promise<ProgramStream | Refused> => {
    // a forced sleep may have come between the use and the turn
    const guest = await held.start();

    if (isRefused(guest)) {
      return guest;
    }

    const prepared = await setUp.prepare(guest);

    if (isRefused(prepared)) {
      return prepared;
    }

    if (prepared === null || prepared.vmID !== guest.vmID) {
      return buildRefused(setUp.refusal, 'this guest is not set up');
    }

    const clash = findClash(prepared.env, start.env);

    if (clash !== null) {
      return buildRefused(setUp.refusal, `your variable ${clash} replaces one of the set-up's`);
    }

    const env = [...prepared.env, ...start.env];
    const stream = await needs.openStream(guest.dial, { ...start, env });

    if (isRefused(stream) || stream.generation === null) {
      return stream;
    }

    const { generation } = stream;
    const stored = await needs.transact(async (trx) => {
      const imp = await needs.imps.writeImp(trx, { id: ask.id, by: 'impd' }, {});

      if (isRefused(imp)) {
        return imp;
      }

      await tables.putFor(trx, imp, 'prepared_sessions', { generation, atMs: needs.now() });

      return null;
    });

    if (stored !== null) {
      stream.close(); // nobody could attach to it with the same promise

      return stored;
    }

    return stream;
  });
```

`prepare` dials the guest while this service holds the imp, and takes no turn. The set-up has 10
seconds and the open has 10, so the turn ends within 20 after the boot.

An attach with `needsSetUp` reads `prepared_sessions` before it opens and again after. A session
whose generation isn't there was started without the set-up, and is refused.

```ts
interface ProgramTables {
  readonly own: Record<never, never>;
  readonly perImp: {
    readonly prepared_sessions: {
      readonly impID: ImpID;
      readonly generation: string;
      readonly atMs: number;
    };
  };
}

const tables = needs.openTables<ProgramTables>({
  feature: 'programs',
  own: {},
  perImp: { prepared_sessions: 'stays' }, // a copy's guest must prove its set-up again
});
```

## Constraints

- A refused caller wakes nothing and counts nothing. The core runs `by` before the start.
- The use lasts from the moment the imp is found until the stream ends, and is let go once.
- `openProgram` takes an imp ID. A name that changes hands in between reaches nobody else.
- impd never starts a program a second time by itself. A start with no answer is an error.
- A set-up that fails refuses only a program with `needsSetUp`. Any other starts without it, and the
  log says so.
- A program without a session gets a hangup when its stream closes. A session goes on, and holds no
  use while nobody is attached.
- A listener that throws is logged, and the program runs on.

## What can arrive in the middle

| Event                       | While it opens                                                                         | While it runs                                |
| --------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------- |
| impd is killed              | nothing was promised, and a set-up runs again                                          | the program gets a hangup; a session goes on |
| killed before the row is in | the session runs, and an attach with `needsSetUp` is refused: end it and start another |                                              |
| the guest dies              | the open fails                                                                         | an error for a program, `lost` for a session |
| a stop somebody asked for   | the plain open fails; the prepared one holds the turn, and the stop waits              | the stream ends with the VM                  |
| the client leaves           | its place in the queue goes; a wake that began goes on                                 | a program gets a hangup                      |
| the imp is claimed          | the claim's own refusal, such as `MOVING`                                              | the stop after the claim ends it             |

## Today's behaviour

| Behaviour                                                  | Here                                                                                                         | Test                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| a use counts before its wake, and goes when the wake fails | kept                                                                                                         | "it counts an exec before its wake and drops it when the wake fails"                                               |
| a command never reaches a namesake                         | kept                                                                                                         | "it fails an exec on an imp read before its name moved to another imp as not found, and runs nothing in the other" |
| a failed set-up refuses only a program that needs it       | kept                                                                                                         | "it refuses the exec when the CA bundle step fails"                                                                |
| a variable that replaces the broker's is refused by name   | kept                                                                                                         | "it refuses an env that replaces a broker variable, and names it"                                                  |
| image builders run their programs through this path        | dropped: [`features/image-builds`](../features/image-builds.md) opens its own guests, with its claim's token | the builder writes one there                                                                                       |

## What holds each boundary

| Boundary                         | Held by                                        | What that can't see                 |
| -------------------------------- | ---------------------------------------------- | ----------------------------------- |
| the service knows no feature     | a type: it gets functions and a refusal's code | nothing known                       |
| the turn stays short             | the two limits of 10 s                         | a `prepare` that ignores its limit  |
| nobody opens a program around it | review: `openStream` is in no feature's needs  | a feature that asks a driver for it |

## Builder decides

- how the agent's answers are parsed
- when rows of generations that the guest no longer lists are removed

## Designer's calls

- One set-up and not a list. A list needs an order and a rule for two that clash, and only the
  broker has one today.
- The rows about prepared sessions live here, because only this service knows that a session began
  with the set-up. The broker never reads them.

## Build steps

1. Move the open path out of the command code into this service, with the broker and the session
   logs registered, changing nothing.
2. Move the `broker_sessions` rows to `prepared_sessions`.
3. Give SSH the same `openProgram`, and delete its own.

## Done when

- [ ] "it opens a second program while the first one runs, and waits for nothing"
- [ ] "it holds the imp from the set-up until the stream is open, and no longer"
- [ ] "it refuses the set-up of an earlier boot"
- [ ] "it lets the use go once, however the stream ends"
- [ ] "it refuses an attach that needs the set-up when the row was never written"
- [ ] "it answers a claimed imp with its owner's refusal"
