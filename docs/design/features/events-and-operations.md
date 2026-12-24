# Following what happens, and waiting for work

How does a client learn of each change, and of the end of the work it asked for?

A client reads all its imps once, and then hears of each change in order. After a break it goes on
from where it was, or is told to start again. For work that outlives a call, such as a restore, it
waits, looks it up later or cancels it. The core writes the log and runs the work. This feature
decides who sees what. This page is a sketch.

## The calls

```ts
const { imps, position } = await client.events.snapshot();

for await (const event of client.events.stream({ after: position })) {
  // { kind: 'ImpChanged', position, atMs, imp: {…}, reason: 'wake' }
  // { kind: 'Position', position }   nothing for you, but go on from here
  // { kind: 'Reset' }                take a new snapshot; the stream ends
}

const operation = await client.operations.wait({ id, revision: 4 }); // 60 s at most
const answer = await client.operations.cancel({ id }); // the operation, or refused: TOO_LATE
```

| Procedure                           | Rule                                                                             |
| ----------------------------------- | -------------------------------------------------------------------------------- |
| `events.snapshot`                   | repairs imps whose VM is gone, as a list does, then reads imps and the log's end |
| `events.stream`, `events.list`      | the same events, live or by page; `after` is required                            |
| `operations.get`, `operations.list` | every kind of work on an imp that the caller may see, open work first            |
| `operations.wait`                   | answers at a newer revision, at the end, when the work is parked, or after 60 s  |
| `operations.cancel`                 | needs `manage` on the imp                                                        |

## Reading the log for one caller

```ts
// features/events-and-operations
export interface EventNeeds {
  readonly imps: Pick<Imps, 'listImps' | 'repairImp' | 'readImp'>;
  readonly events: Pick<Core['events'], 'read' | 'follow'>;
  readonly transact: Core['transact'];
  readonly canSee: (caller: Caller, imp: Imp) => boolean; // the access service
  readonly isHostManager: (caller: Caller) => Promise<boolean>; // the same
  readonly stopping: Stop;
}

async function readSnapshot(needs: EventNeeds, caller: Caller) {
  for (const each of await needs.imps.listImps('shown')) {
    await needs.imps.repairImp(each.id); // only tries, and waits for no change under way
  }

  return needs.transact(async (trx) => {
    const end = await needs.events.read(null, 0, trx);

    if (isRefused(end)) {
      return end;
    }

    const imps = await needs.imps.listImps('shown', trx);

    return { position: end.next, imps: imps.filter((each) => needs.canSee(caller, each)) };
  });
}
```

```ts
async function* streamEvents(
  needs: EventNeeds,
  caller: Caller,
  after: EventPosition,
  signal: Stop,
) {
  const news = createNews(needs.events.follow); // remembers that something came, also before a wait
  let position = after;

  try {
    while (!signal.aborted) {
      const page = await needs.events.read(position, 500);

      if (isRefused(page)) {
        yield { kind: 'Reset' as const };

        return;
      }

      const seen = await pickSeen(needs, caller, page.events);
      yield* seen;
      position = page.next;

      if (seen.length < page.events.length) {
        yield { kind: 'Position' as const, position };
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

`signal` aborts when the client leaves, when a credential of the caller ends, when the caller
expires or when impd stops.

### An imp that comes into sight or leaves it

A token may see the project `shop` alone. The imp `web` moves from `shop` to `lab`. Judged only by
the imp as it is after the change, the event is hidden, and the client keeps `web` in its table for
ever. So each change is judged twice, on the imp before it and on the imp after it.

```ts
// What one caller hears of a change. "before" and "after" are the imp then, null when there was none.
function pickChange(
  before: Imp | null,
  after: Imp | null,
  isSeen: (imp: Imp) => boolean, // the caller may see it, and no claim hides it
): 'ImpAdded' | 'ImpChanged' | 'ImpRemoved' | null {
  const had = before !== null && isSeen(before);
  const has = after !== null && isSeen(after);

  if (had && has) {
    return 'ImpChanged';
  }

  return has ? 'ImpAdded' : had ? 'ImpRemoved' : null;
}
```

- `StoredEvent.was` is the imp before the change, and `StoredEvent.imp` the imp after it.
- On the wire, `kind` names what happened, and `position` is a text that only impd can read. This
  page owns both, and every client reads them as they are here.
- An imp that arrives from another host is hidden until the move ends. It then counts as added.
- An `ImpRemoved` that stands for a loss of sight has the imp as the caller last could see it, and
  nothing of its new place.

## Constraints

- An event shows the imp as it was then, never as it is at the read.
- A caller's position moves past events that it may not see, and never tells what they were.
- An event about an imp from another part, such as `CheckpointAdded`, is judged by the imp in it. An
  event with no imp shows only to a manager of the whole host.
- An event about many imps gives a count and no names.
- An event that can't be read by its schema goes out as `Unreadable`, with its position and the
  imp's ID when the caller may see the imp. The client then reads that imp again.
- A comment goes out every 5 s on a quiet stream.
- A position is one opaque text. One of another log, such as that of a database that was put back,
  or one before the cut, gives `Reset`.

## Waiting for work

```ts
// the caller sees the work when it sees the imp; without the imp, when it started the work
async function isOperationSeen(needs: EventNeeds, caller: Caller, row: StoredOperation) {
  const imp = row.impID === null ? null : await needs.imps.readImp(row.impID);

  if (imp !== null && imp.claim?.isHidden !== true) {
    return needs.canSee(caller, imp);
  }

  const isStarter = isSamePrincipal(row.startedBy, caller.principal.id);

  return (isStarter && caller.principal.canOwn) || (await needs.isHostManager(caller));
}
```

- Work that the caller may not see answers `NOT_FOUND`, as work that doesn't exist.
- A wait looks again at the caller's rights before it answers. Leaving it never cancels the work.
- A wait starts to follow before it reads, so an end in between isn't missed.
- **A cancel** checks the caller in the transaction that stores the request. It answers with the
  operation, which may still run while it undoes its steps. `TOO_LATE` says that the last step has
  begun or that the work has ended. The caller then reads the outcome.
- **Parked work** answers a wait at once, with `parked.why`. The client's helper stops waiting and
  gives its caller that reason, because time alone won't end it.
- An ended operation can be read for 30 days, and a retry key works for 24 hours after the end.

## What can arrive in the middle

| Event                          | A stream                                      | A wait or a cancel                                     |
| ------------------------------ | --------------------------------------------- | ------------------------------------------------------ |
| impd is killed or restarts     | it breaks, and goes on from the last position | it breaks; the work goes on, and the client asks again |
| the log is cut past the reader | `Reset`                                       | nothing: work keeps its own rows                       |
| the caller's credential goes   | it ends                                       | `UNAUTHORIZED`                                         |
| the imp is removed             | `ImpRemoved`                                  | the starter still reads the outcome                    |
| the same cancel twice          | nothing                                       | the same answer                                        |
| a client that reads too slowly | it waits at its position, and may get `Reset` | nothing                                                |

The core cuts the log every hour, at 7 days or 100,000 events. This feature has no table, hook, loop
or stored work of its own. Its only state is the position of each open stream.

## Where it strains

- Every kind of work shows here, though this feature knows no kind. It shows the name and the result
  as they are stored, and the feature that owns the kind describes them in the API contract.
- It decides sight for events that other features append. That holds because the core adds the imp
  to each of them.

## Behaviour kept and changed

| Behaviour                                            | Here                                                   | Test                                                           |
| ---------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| a client goes on after a restart                     | kept                                                   | `open-event-stream.test.ts`                                    |
| a position of another log gives `Reset`              | kept                                                   | `create-event-routes.test.ts`                                  |
| the stream starts with a snapshot                    | changed: a call of its own, so `Reset` has one meaning | the builder writes "it misses no change around a snapshot"     |
| an event shows the imp as it is at the read          | changed: as it was then                                | the builder writes "it shows the imp of that moment"           |
| an imp that leaves a caller's sight just goes silent | changed: `ImpRemoved`                                  | the builder writes "it removes an imp that leaves sight"       |
| an unreadable event is left out                      | changed: `Unreadable`                                  | `create-event-check.test.ts`                                   |
| only creates show as operations                      | changed: all work on an imp                            | the builder writes "it shows a restore to who may see the imp" |

## Builder decides

- the size of a page, and how `createNews` waits
- how the client's helper reports steps

## Done when

- [ ] "it misses no change around a snapshot": an imp changes between the two reads
- [ ] "it goes on from a position after a restart", with no event twice and none missing
- [ ] "it says Reset when the log was cut, and when the database was put back"
- [ ] "it removes an imp that leaves sight, and adds one that comes into it"
- [ ] "it moves the position past hidden events, and shows nothing of them"
- [ ] "it ends a stream when the caller's token goes"
- [ ] "it answers a wait at once when the work is parked"
- [ ] "it refuses a late cancel with TOO_LATE, and the work's outcome stands"
