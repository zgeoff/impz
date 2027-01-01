# Following what happens, and waiting for work

How does a client learn of each change, and of the end of the work it asked for?

A client reads all its imps once, and then hears of each change in order. After a break it goes on
from where it was, or is told to start again. For work that outlives a call, such as a restore, it
waits, looks it up later or cancels it. The core writes the log and runs the work. This feature
decides who sees what.

## The calls

```ts
const { imps, position } = await client.events.snapshot(); // position: { after, logID }

for await (const event of await client.events.stream(position)) {
  // { v: 1, ev: 'ImpChanged', reason: 'woke', imp: {…}, seq, logID, at }
  // { v: 1, ev: 'Position', seq, logID, at }   nothing for you, but go on from here
  // { v: 1, ev: 'Reset', seq, logID, at }      take a new snapshot; the stream ends
}

const operation = await client.operations.wait({ id, revision: 4 }); // 60 s at most
const answer = await client.operations.cancel({ id }); // the operation, or refused: TOO_LATE
```

| Procedure                           | Rule                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------- |
| `events.snapshot`                   | the log's end, and then each imp that the caller may see, as an `EventImp`      |
| `events.stream`, `events.list`      | the same events, live or by page; `after` and `logID` are required              |
| `operations.get`, `operations.list` | every kind of work on an imp that the caller may see, open work first           |
| `operations.wait`                   | answers at a newer revision, at the end, when the work is parked, or after 60 s |
| `operations.cancel`                 | needs `manage` on the imp, or on the host for work without an imp               |

- A snapshot repairs nothing. An imp whose VM has just died shows as running until the next pass of
  [guest activity](../../../services/daemon/src/services/guest-activity/DESIGN.md), 2 s at most, and
  that pass then gives an event.
- impd reads the position first and then the imps, so the client misses no change. A change made
  between the two reads is in the snapshot and comes again as an event. `ImpAdded` and `ImpChanged`
  have the whole imp, so applying one twice does no harm. While a client reads those events, its
  copy can show an older state of the imp, until the last of them.
- A position is `{ after, logID }`, the `seq` and the `logID` of the last event that the client has
  read. It has the `logID`, because after a database is put back the same `seq` stands for another
  event.
- `events.list` takes a `limit` of up to 1,000, and answers with the events, the next `after` and
  `logID`, and `hasMore`.
- `operations.list` reads all stored work of the kinds that it shows, and answers with the open work
  first and then the newest: 100 operations, or as many as a `limit` of up to 1,000 asks for. It has
  no filter by imp or by state. Adding one later is no break, because the input would be optional.
- `operations.list` shows the copy that a checkpoint makes, even after it has ended. It shows the
  copies of a backup only while they run, because nobody asked for each one.

## What an event says

The API package holds the schema of each event that a client gets, with the reasons and the detail
of a change, in [`imp-event-schema.ts`](../../../libs/api/src/schemas/imp-event-schema.ts). Keep
these schemas out of this feature's folder, because the core and the client use them in a build
without this feature too. The test
`it creates, sleeps and wakes an imp in a build without Events and operations` in
`scripts/generate/generate-public-api.test.ts` covers that build.

The types below are the form that those schemas take in v9. The fields of an event are flat: an
event of a part has its own fields beside `ev`, with the ID and the name of its imp. A client that
wants the whole imp calls `imps.get`.

```ts
// the view of imps.get, made for no one caller
export type EventImp = ImpView;

interface Placed {
  readonly v: 1; // the version of the format
  readonly seq: number; // with logID, the position of the event
  readonly logID: string;
  readonly at: Date;
}

export type ImpEvent =
  // "appeared": it came into the caller's sight, or arrived from another host
  | (Placed & {
      readonly ev: 'ImpAdded';
      readonly reason: 'created' | 'appeared';
      readonly imp: EventImp;
    })
  | (Placed & {
      readonly ev: 'ImpChanged';
      readonly reason: ChangeReason;
      readonly imp: EventImp;
      readonly detail?: Json; // times, steps, what started it, and why a boot was cold
    })
  | (Placed & { readonly ev: 'ImpRemoved'; readonly imp: EventImp })
  | (Placed & {
      // with the fields of its kind beside these, such as `checkpoint`
      readonly ev: PartEventKind;
      readonly name: string;
      readonly impID?: ImpID; // always there on MoveStarted and MoveAborted
    })
  | (Placed & { readonly ev: 'Position' | 'Reset' });

export type PartEventKind =
  | 'CheckpointAdded'
  | 'CheckpointRemoved'
  | 'MoveStarted'
  | 'MoveAborted'
  | 'AgentExec' // a command outside the container
  | 'GovernorDecision' // host memory let an imp in, refused it, or put it to sleep
  | 'broker.setup-failed';

export type ChangeReason =
  | 'booted'
  | 'woke'
  | 'slept'
  | 'stopped'
  | 'failed'
  | 'repaired'
  | 'adopted'
  | 'restored'
  | 'resized'
  | 'updated'
  | 'held'
  | 'released'
  | 'exposed';
```

The word in the log is `StoredEvent.kind`, and the core's own are those that
[`toCoreFact`](../../../services/daemon/src/core/events/to-core-fact.ts) gives. When it is one of
the reasons, the event goes out as an `ImpChanged` with that reason, whichever part wrote it. Each
fact gives one word:

| Word                          | Who writes it, and when                                           |
| ----------------------------- | ----------------------------------------------------------------- |
| `created`, `removed`          | the core, for a new row and for its end                           |
| `booted`, `woke`              | the core, for `running`: after a cold boot, and from saved memory |
| `slept`, `stopped`, `failed`  | the core, for the fact of that name                               |
| `repaired`                    | the core, when it finds that a VM or its memory is gone           |
| `adopted`                     | the core at a start, for a VM that outlived the old impd          |
| `restored`, `resized`         | the core, for `disk-swapped`, and for each new size               |
| `updated`                     | the core, for settings, and for a claim that is set or changed    |
| `held`, `released`, `exposed` | [leases](./leases.md) and [public exposure](./public-exposure.md) |

`disk-made`, `memory-spent`, `disk-measured`, `disk-fitted` and `disk-written` give no event, and no
client hears of them.

An event and a snapshot have the same view of an imp, with the names of `imps.get` and the fields
that features add. Nothing needs a view with fewer fields, and it would break each client that reads
events.

In an event, the fields that come from the imp's row are as they were then. These are worked out at
the read:

- the fields that features add or that impd measures, such as `sessions` and `ramMib`;
- `holdUntil`, which goes once the hold has ended;
- `lastRequestAt` while a request is open, and `resources.awakeMs` for an imp that was awake then.

The view is made for no one caller, so it differs from `imps.get` in these fields:

- It has no `canExec` and no `allowedActions`, which say what one caller may do.
- `leases` counts all leases in `otherCount` and lists none. `imps.get` lists all of them to a
  manager of the host, and to any other caller its own.
- `public` has no `warning` that the DNS record is late.

When an imp leaves a caller's sight, its `ImpRemoved` has only what `showCore` gives for the moment
of the event. None of it is worked out at the read, because that caller may no longer read how the
imp is now.

## Reading the log for one caller

```ts
// features/events-and-operations
export interface EventDeps {
  readonly imps: Pick<Imps, 'listImps' | 'readImp'>;
  readonly events: Pick<Core['events'], 'read' | 'follow'>;
  readonly operations: Pick<Core['operations'], 'list' | 'follow' | 'cancel'>;
  readonly access: Pick<Access, 'canSee' | 'checkImp' | 'checkHost'>;
  readonly showEventImps: (imps: readonly Imp[]) => Promise<readonly EventImp[]>;
  readonly stopping: Stop;
  readonly after: (ms: number) => Stop; // aborts after that long, for the 60 s and the comments
  readonly nowMs: () => number;
}

const readSnapshot = async (deps: EventDeps, caller: Caller) => {
  // first, so the log after it holds each change made while the imps are read
  const end = await deps.events.read(null, 0);

  if (isRefused(end)) {
    return end;
  }

  const imps = await deps.imps.listImps('shown');
  const seen = imps.filter((each) => deps.access.canSee(caller, each));

  // the wire has { after, logID }
  return { position: toCursor(end.next), imps: await deps.showEventImps(seen) };
};
```

```ts
async function* streamEvents(deps: EventDeps, call: HostCall, after: EventPosition) {
  const { expiresAtMs } = call.caller.principal;

  // "ended" fires for a removal or a lost right, and not for an expiry
  const expiry = expiresAtMs === null ? [] : [deps.after(Math.max(0, expiresAtMs - deps.nowMs()))];
  const signal = AbortSignal.any([call.signal, call.caller.ended, deps.stopping, ...expiry]);
  const news = createNews(deps.events.follow); // remembers that something came, also before a wait
  let position = after;

  try {
    while (!signal.aborted) {
      const page = await deps.events.read(position, 500);

      if (isRefused(page)) {
        yield buildCursorEvent('Reset', await readEnd(deps)); // the end of this log

        return;
      }

      const seen = page.events.flatMap((each) => pickSeen(deps, call.caller, each) ?? []);
      yield* seen;
      position = page.next;

      if (seen.length < page.events.length) {
        yield buildCursorEvent('Position', position);
      }

      if (page.events.length === 0) {
        await news.wait(signal);
      }
    }
  } finally {
    news.end();
  }
}
```

### An imp that comes into sight or leaves it

A token may see the project `shop` alone. The imp `web` moves from `shop` to `lab`. If impd judged
the event only by the imp after the change, it would hide the event, and the client would keep `web`
in its table for ever. So each change is judged twice, on the imp before it and on the imp after it.

```ts
// What one caller hears of a change. "was" and "imp" are null when there was none.
function pickChange(
  event: Pick<StoredEvent, 'kind' | 'was' | 'imp'>,
  isSeen: (imp: Imp) => boolean, // the caller may see it, and no claim hides it
): 'ImpAdded' | 'ImpChanged' | 'ImpRemoved' | null {
  // a part's event has no imp from before, and changed no field that decides who sees the imp
  const before = event.was ?? (event.kind === 'created' ? null : event.imp);
  const had = before !== null && isSeen(before);
  const has = event.imp !== null && isSeen(event.imp);

  if (had && has) {
    return 'ImpChanged';
  }

  return has ? 'ImpAdded' : had ? 'ImpRemoved' : null;
}
```

- An imp that arrives from another host is hidden until the move ends. It then counts as added.
- An `ImpRemoved` that stands for a loss of sight has the imp as the caller last could see it, and
  nothing of its new place.

## Constraints

- An event shows the imp's row as it was then, never as it is at the read.
- A caller's position moves past events that it may not see, and never tells what they were.
- An event of a part, such as `CheckpointAdded`, is judged by the imp that the log holds with it.
  One with no imp shows only to a caller with `manage` on the host.
- An event about many imps gives a count and no names.
- impd leaves out an event that fails its schema, and reports it in impd's own log. The position
  moves past the event. The client isn't told, because the repair belongs in impd.
- A comment goes out every 5 s on a quiet stream.
- A position of another log, such as that of a database that was put back, or one before the cut,
  gives `Reset`. `events.list` answers it as its one event.
- A stream ends when a credential of the caller ends, expires or loses a right. The client connects
  again from its position, and gets what it may see now.

## Waiting for work

On the wire an operation is an [`Operation`](../../../libs/api/src/schemas/operation-schema.ts),
with the name and the state of each step.

```ts
// the caller sees the work when it sees the imp; without the imp, when it started the work
async function checkSight(deps: EventDeps, caller: Caller, row: StoredOperation, trx: Trx) {
  const imp = row.impID === null ? null : await deps.imps.readImp(row.impID, trx);
  const hidden = buildRefused('NOT_FOUND', 'there is no operation with this ID');

  if (imp !== null && imp.claim?.isHidden !== true) {
    return deps.access.canSee(caller, imp) ? null : hidden;
  }

  const { id, canOwn } = caller.principal;

  if (canOwn && row.startedBy?.iss === id.iss && row.startedBy.sub === id.sub) {
    return null;
  }

  return (await deps.access.checkHost(caller, 'manage')(trx)) === null ? null : hidden;
}

const cancelOperation = (deps: EventDeps, caller: Caller, operationID: string) =>
  deps.operations.cancel(operationID, async (trx) => {
    const [row] = await deps.operations.list({ id: operationID }, trx);

    if (row === undefined) {
      return buildRefused('NOT_FOUND', 'there is no operation with this ID');
    }

    const unseen = await checkSight(deps, caller, row, trx);

    if (unseen !== null) {
      return unseen;
    }

    const imp = row.impID === null ? null : await deps.imps.readImp(row.impID, trx);

    return imp === null
      ? deps.access.checkHost(caller, 'manage')(trx)
      : deps.access.checkImp(caller, { scope: 'manage' })(trx, imp);
  });
```

- Work that the caller may not see answers `NOT_FOUND`, as for work that doesn't exist.
- A wait looks again at the caller's rights before it answers. Leaving it never cancels the work.
- A wait starts to follow before it reads, so an end in between isn't missed.
- **A cancel** answers with the operation, which may still run while it undoes its steps. `TOO_LATE`
  says that the last step has begun or that the work has ended. The caller then reads the outcome.
- **Parked work** answers a wait at once, with `parked.why`. The client's helper stops waiting and
  gives its caller that reason, because time alone won't end it. A cancel of parked work whose kind
  this impd doesn't know ends it as failed, and undoes nothing.
- An ended operation can be read for 30 days, and a retry key works for 24 hours after the end.

## What can arrive in the middle

| Event                          | A stream                                      | A wait or a cancel                                                             |
| ------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------ |
| impd is killed or restarts     | it breaks, and goes on from the last position | it breaks; the work goes on, and the client asks again                         |
| the log is cut past the reader | `Reset`                                       | nothing: work keeps its own rows                                               |
| the caller's credential goes   | it ends                                       | `UNAUTHORIZED`                                                                 |
| the imp is removed             | `ImpRemoved`                                  | the starter still reads the outcome                                            |
| the same cancel twice          | nothing                                       | the same answer while the steps are undone; `TOO_LATE` once the work has ended |
| a client that reads too slowly | it waits at its position, and may get `Reset` | nothing                                                                        |

The core cuts the log every hour, at 7 days or 100,000 events. It holds one row for each fact and
none for a step of an operation, because the cut and the limit of a page count rows. This feature
has no table, hook, loop or stored work of its own, and adds nothing to an answer of another part.
Its only state is the position of each open stream.

## Behaviour kept and changed

| Behaviour                                              | Here                                                   | Test                                                           |
| ------------------------------------------------------ | ------------------------------------------------------ | -------------------------------------------------------------- |
| a client goes on after a restart                       | kept                                                   | `open-event-stream.test.ts`                                    |
| a position of another log gives `Reset`                | kept                                                   | `create-event-routes.test.ts`                                  |
| the words of `reason`, and what `detail` holds         | kept                                                   | `create-event-routes.test.ts`                                  |
| an event has `ev` and `at`                             | kept                                                   | `create-event-routes.test.ts`                                  |
| an event has `seq` and `logID`                         | kept                                                   | `create-event-routes.test.ts`                                  |
| a client may leave out `logID` with its position       | changed: refused                                       | `create-event-routes.test.ts`                                  |
| a part's event has its fields beside the envelope      | kept                                                   | `read-api-event.test.ts`                                       |
| the stream starts with a snapshot                      | changed: a call of its own, so `Reset` has one meaning | the builder writes "it misses no change around a snapshot"     |
| an event has the view of `imps.get`, for no one caller | kept                                                   | `create-event-routes.test.ts`                                  |
| an imp that leaves a caller's sight just goes silent   | changed: `ImpRemoved`                                  | the builder writes "it removes an imp that leaves sight"       |
| an unreadable event is logged and left out             | kept                                                   | `create-event-check.test.ts`                                   |
| only creates show as operations                        | changed: all work on an imp                            | the builder writes "it shows a restore to who may see the imp" |

## Builder decides

- how many events one read of a stream takes, and how `createNews` waits
- how the client's helper reports steps

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] A stream ends when the caller's dashboard session expires, and when its token is removed:
      `it ends a dashboard stream at the session’s expiry` and
      `it ends an event stream when its token is removed` in
      `features/events-and-operations/create-event-routes.test.ts`
- [x] "it gives an imp the same fields in a snapshot, an event and imps.get" passes, and names each
      field that differs, in `features/events-and-operations/create-event-routes.test.ts`. For the
      field `move`, see
      `it shows an open move on the imp in a snapshot, an event and imps.get alike` in
      `features/moves/create-move-calls.test.ts`, and for `leases`,
      `it counts the leases in a snapshot and an event, and lists them in imps.get` in
      `features/leases/create-leases.test.ts`
- [x] "it misses no change around a snapshot" passes: an imp changes between the two reads, in
      `features/events-and-operations/create-event-routes.test.ts`
- [x] A stream goes on from a position after a restart, with no event twice and none missing:
      `it sends a stream that resumes across an impd restart every event it missed` and
      `it replays a checkpoint capture once across a restart and a numeric reconnect` in
      `features/events-and-operations/create-event-routes.test.ts`
- [x] A stream says `Reset` for a position that the log has cut or that is from another log, and
      each copy of a database that is put back gets a log of its own:
      `it sends a reset and ends for a cursor older than the oldest event it keeps` and
      `it sends a reset and ends for a cursor with $title` in
      `features/events-and-operations/open-event-stream.test.ts`, and
      `#writeConsistentCopy gives each restore of one copy a log ID of its own` in
      `platform/db/write-database-copy.test.ts`
- [x] "it removes an imp that leaves sight, and adds one that comes into it" passes, in
      `features/events-and-operations/create-event-routes.test.ts`
- [x] The position moves past hidden events, and nothing of them is shown:
      `it sends a limited token the position past the events it may not see` in
      `features/events-and-operations/create-event-routes.test.ts`
- [x] "it gives one reason for each fact" walks the table of words, in
      `features/events-and-operations/create-event-routes.test.ts`, and
      `it gives one reason for a hold, and one for the leases that a forced stop ends` walks the
      words of a hold and a lease, in `features/leases/create-leases.test.ts`
- [x] A stream ends when the caller's token goes:
      `it ends an event stream when its token is removed` in
      `features/events-and-operations/create-event-routes.test.ts`
- [x] A wait is answered at once when the work is parked:
      `#operations.wait shows parked work and ends the wait even at the current revision` in
      `features/events-and-operations/create-operation-routes.test.ts`
- [x] A late cancel is refused with `TOO_LATE`, and the work's outcome stands:
      `#operations.cancel refuses a restore once swap starts and keeps its result private through completion`
      in `features/events-and-operations/create-operation-routes.test.ts`
- [x] Each fact takes one place in the log and in a page, and the work behind it takes none:
      `it fills a page with facts, each of them once, and with none of the work behind them` in
      `features/events-and-operations/create-event-routes.test.ts`
- [x] Only a host manager cancels work that has no imp:
      `#operations.cancel lets only a host manager cancel a live backup capture` in
      `features/events-and-operations/create-operation-routes.test.ts`
