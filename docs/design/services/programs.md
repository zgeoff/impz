# Running a program in a guest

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

[Current behaviour](../../../services/daemon/src/services/programs/DESIGN.md) says what the service
does now. The code has the types:
[`createPrograms`](../../../services/daemon/src/services/programs/create-programs.ts) makes the
service, [`ProgramRequest`](../../../services/daemon/src/services/programs/types.ts) is one call,
and [`OpenProgram`](../../../services/daemon/src/services/programs/types.ts) is what commands and
SSH call. `addSetUp` takes the one thing that a guest needs before a program starts, and
`onSessionOpened` a listener that hears of each new session. The service reaches the guest agent and
the records of prepared sessions only through
[`ProgramDrivers`](../../../services/daemon/src/services/programs/types.ts). The sketches on this
page show the calls of the core that step 15.8 and the end of the old wiring lead to.
[Remaining work](#remaining-work) lists where the code differs from them.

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
  const use = await deps.imps.openGuest(ask, { countAs: 'exec', mode });

  if (isRefused(use)) {
    return use;
  }

  const stream = await openStream(use, ask, request).catch((error: unknown) => {
    use.end();
    throw error;
  });

  if (isRefused(stream)) {
    use.end();

    return stream;
  }

  request.signal.addEventListener('abort', stream.close);

  // the client or its credential went during the wake or the open
  if (request.signal.aborted) {
    stream.close();
  }

  void stream.ended.finally(use.end);

  return stream;
};

const openStream = (use: Guest, ask: Ask, { start, needsSetUp }: ProgramRequest) => {
  if (!needsSetUp) {
    return openPlain(use, start);
  }

  return start.kind === 'attach' ? attachPrepared(use, start) : openPrepared(ask, start);
};

const openPlain = async (guest: Guest, start: ProgramStart) => {
  // null when it fails: the program starts without; an attach and an agent's command need none
  const isBare = start.kind === 'attach' || start.kind === 'agent';
  const setUp = isBare ? null : await prepareOrLog(guest);
  const env = [...(setUp?.env ?? []), ...start.env];
  const stream = await deps.openStream(guest.dial, { ...start, env });

  if (!isRefused(stream) && start.kind === 'session' && stream.created) {
    tellSessionOpened(guest, stream);
  }

  return stream;
};
```

Two programs in a running imp never wait for each other: `openPlain` takes no turn.

## Hard case: a program that can't do without the set-up

With `needsSetUp` a program or a session starts only if the set-up and the start land in the same
boot. So it takes the turn, and gives it back as soon as the stream is open.

```ts
const openPrepared = (ask: Ask, start: ProgramStart) =>
  deps.imps.withImp(ask, async (held): Promise<ProgramStream | Refused> => {
    // a forced sleep may have come between the use and the turn
    const guest = await held.start();

    if (isRefused(guest)) {
      return guest;
    }

    const prepared = await setUp.prepare(guest, AbortSignal.timeout(10_000));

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
    const stream = await deps.openStream(guest.dial, { ...start, env });

    if (isRefused(stream) || stream.generation === null) {
      return stream;
    }

    if (!stream.created) {
      return requirePrepared(stream); // it joined a session: its row decides, as for an attach
    }

    const { generation } = stream;
    tellSessionOpened(guest, stream); // at once, and with the guest that runs it

    const stored = await deps.transact(async (trx) => {
      const imp = await deps.imps.writeImp(trx, { id: ask.id, by: 'impd' }, {});

      if (isRefused(imp)) {
        return imp;
      }

      await tables.putFor(trx, imp, 'prepared_sessions', { generation, atMs: deps.now() });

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

An attach starts nothing, wakes nothing and writes no row. It shows the session only when that very
run of it began with the set-up. A guest drops its present viewer as soon as it gets an attach, so
the service reads the row first and sends the generation with the attach. The guest refuses when it
runs another one by then.
[`openPreparedAttach`](../../../services/daemon/src/services/programs/create-program-opener.ts) does
this. For an agent that can't compare generations, the agent client's
[`openCheckedAttach`](../../../services/daemon/src/vm/agent-client/open-checked-attach.ts) has
another path.

A generation is never used twice, so one read before the open settles it. The rows move to this
table in step 15.8:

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

const tables = deps.openTables<ProgramTables>({
  feature: 'programs',
  own: {},
  perImp: { prepared_sessions: 'stays' }, // a copy's guest must prove its set-up again
});
```

## Constraints

- A refused caller wakes nothing and counts nothing. The core runs `by` before the start.
- The use lasts from the moment the imp is found until the stream ends, and is let go once. The core
  [writes the times](../core/holding-an-imp.md#when-an-imp-was-last-used).
- `openProgram` takes an imp ID. A name that changes hands in between reaches nobody else.
- impd never starts a program a second time by itself. A start with no answer is an error.
- A set-up that fails refuses only a program with `needsSetUp`. Any other starts without it, and the
  log says so.
- The caller's `signal` ends the wait, and closes the stream once it is open.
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

| Behaviour                                                  | Here                                                                                                         | Test                                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| a use counts before its wake, and goes when the wake fails | kept                                                                                                         | "it counts an exec before its wake and drops it when the wake fails"                         |
| a command never reaches a namesake                         | kept                                                                                                         | "it fails a $label exec on an imp read before its name moved, and runs nothing in the other" |
| a failed set-up refuses only a program that needs it       | kept                                                                                                         | "it refuses the exec when the CA bundle step fails"                                          |
| a variable that replaces the broker's is refused by name   | kept                                                                                                         | "it refuses an env that replaces a broker variable, and names it"                            |
| image builders run their programs through this path        | dropped: [`features/image-builds`](../features/image-builds.md) opens its own guests, with its claim's token | the builder writes one there                                                                 |

## What holds each boundary

| Boundary                         | Held by                                                             | What that can't see                 |
| -------------------------------- | ------------------------------------------------------------------- | ----------------------------------- |
| the service knows no feature     | a type: it gets functions and a refusal's code                      | nothing known                       |
| the agent and rows come as calls | lint: it imports only types from the agent client and `platform/db` | nothing known                       |
| the turn stays short             | the two limits of 10 s                                              | a `prepare` that ignores its signal |
| nobody opens a program around it | review: `openStream` is in no feature's deps                        | a feature that asks a driver for it |

## Builder decides

- how the agent's answers are parsed
- when rows of generations that the guest no longer lists are removed

## Designer's calls

- There is one set-up, because only the broker has one today. A list would need an order and a rule
  for two that clash.
- The rows about prepared sessions live here, because only this service knows that a session began
  with the set-up. The broker never reads them.

## Remaining work

- In step 15.8, move the `broker_sessions` rows to `prepared_sessions` and open that table here. Now
  the [wiring](../../../services/daemon/src/impd/programs/build-program-drivers.ts) hands the
  service functions that read and write them in
  [`platform/db`](../../../services/daemon/src/platform/db/write-broker-session.ts).
- Take an imp ID and a `Check`, and answer with a `Refused`. Now the service takes an
  [`ImpTarget`](../../../services/daemon/src/platform/db/read-imp-by-target.ts), and a refusal is a
  thrown error. Commands already calls `openProgram` as this page shows it, through the
  [wiring](../../../services/daemon/src/impd/programs/make-open-program.ts). Remove that file when
  SSH no longer needs the `ImpTarget` form.
- Give `addSetUp` a refusal code and a `prepare` that returns null when there is nothing to give.
  Now the [wiring](../../../services/daemon/src/impd/create-parts.ts) gives it functions that make
  the broker's errors.
- Remove `openExec` and `openAttach` from the imp runtime when SSH calls this service in step 17.14.
  Until then the runtime hands itself to the service as a
  [`ProgramRuntime`](../../../services/daemon/src/vm/guest-channels/types.ts) and gets an
  `ExecBackend` back. Both types stay in the vm layer, because the imps layer names them and can't
  import a service.

## Done when

A ticked line names the test that proves it. Unless a line names another file, the tests are in
[create-programs.test.ts](../../../services/daemon/src/services/programs/create-programs.test.ts)
and
[check-broker-attach.test.ts](../../../services/daemon/src/services/programs/check-broker-attach.test.ts).

- [x] A second program opens while the first one runs, and waits for nothing:
      `it opens a second program while the first program still has a use`
- [x] The imp is held from the set-up until the stream is open, and no longer:
      `it runs no lifecycle operation between the CA bundle step and the start` and
      `it gives the turn back while a program that needed the set-up still runs`
- [x] The set-up of an earlier boot is refused:
      `it refuses a required program when the VM changes during set-up`
- [x] A program whose client or credential went while it opened is closed, and lets the use go:
      `#openExec never sends the start frame when the caller leaves during broker setup` for a
      client that goes before the start,
      `it closes the guest viewer and lets the use go when the caller leaves during cold-boot lookup`
      for one that goes after it, and
      `it closes an exec that is still opening and ends its guest use when its token is removed` in
      `features/commands/create-commands.test.ts`
- [x] The use is let go once, however the stream ends:
      `it lets a use go once when $first and every other end follows`
- [x] An attach that needs the set-up is refused when the row was never written, and writes none:
      `it refuses a direct attach to an unprepared generation without replacing its viewer`
- [x] Nothing starts for an attach whose guest slept in between:
      `it asks and starts nothing for an attach with options %p that waits while its guest falls asleep`
      and
      `it starts nothing for an attach with options %p whose guest falls asleep before it answers`
- [x] A session is told of with the guest that runs it:
      `it tells of a new session with the guest that runs it when an earlier guest stopped`
- [x] A claimed imp is answered with its owner's refusal:
      `it refuses %s through Programs while a claim holds the imp`
