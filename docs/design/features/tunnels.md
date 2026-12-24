# Ports forwarded in either direction

What keeps an imp awake when a port is forwarded, and what happens to the forward when it sleeps?

A tunnel carries one connection from the caller's machine to a port in the guest. A reverse forward
listens in the guest, and hands each client there to the caller's machine. A connection counts as a
use. A listener that waits for clients doesn't, so an idle imp still sleeps, and then its listener
ends.

## The three calls

```ts
export interface TunnelNeeds {
  readonly imps: Pick<Imps, 'openGuest' | 'readImp'>;
  readonly access: Pick<Access, 'findCaller' | 'checkImp' | 'recordCall'>;
  readonly log: Log;

  // the guest agent's protocol, from the drivers; 10 s to answer, then it throws
  readonly dialPort: (dial: Guest['dial'], port: number) => Promise<Connection>;
  readonly listenInGuest: (dial: Guest['dial'], where: ListenTarget) => Promise<GuestListener>;
  readonly acceptFromGuest: (
    dial: Guest['dial'],
    listenerID: string,
    client: number,
  ) => Promise<Connection>;
}

// kept in memory, under the listener's ID
interface Forward {
  readonly impID: ImpID;
  readonly vmID: string;
  readonly holder: string; // the caller that listened: its principal's ID and credential
  readonly listener: GuestListener;
}
```

[`GuestListener` and `ListenTarget`](../contract/services/guest-listener.ts) are shared with
[SSH](./ssh.md).

```ts
// one of the imp's 256; a refusal is TUNNEL_LIMIT
type TakePlace = (id: ImpID) => Place | Refused;

interface Place {
  readonly giveBack: () => void; // once, however often it is called
}

type OpenStream = (guest: Guest) => Promise<Connection | Refused>;

const openCounted = async (ask: Ask, mode: 'wake' | 'wait', openStream: OpenStream) => {
  const place = takePlace(ask.id); // before the wake, so 257 callers can't all wait for one

  if (isRefused(place)) {
    return place;
  }

  try {
    const guest = await needs.imps.openGuest(ask, { countAs: 'tunnel', mode });

    if (isRefused(guest)) {
      place.giveBack();

      return guest;
    }

    const stream = await openStream(guest).catch((error: unknown) => {
      guest.end();
      throw error;
    });

    if (isRefused(stream)) {
      guest.end();
      place.giveBack();

      return stream;
    }

    return {
      ...stream,
      close: () => {
        stream.close();
        guest.end();
        place.giveBack();
      },
    };
  } catch (error) {
    place.giveBack();
    throw error;
  }
};

// to a port in the guest: wakes the imp, and keeps it awake until the connection ends
const open = (ask: Ask, port: number): Promise<Connection | Refused> =>
  openCounted(ask, 'wake', (guest) => needs.dialPort(guest.dial, port));
```

```ts
// wakes the imp, and then holds only its place
const listen = async (
  ask: Ask,
  holder: string,
  where: ListenTarget,
): Promise<Forward | Refused> => {
  const place = takePlace(ask.id);

  if (isRefused(place)) {
    return place;
  }

  try {
    const guest = await needs.imps.openGuest(ask, { countAs: null, mode: 'wake' });

    if (isRefused(guest)) {
      place.giveBack();

      return guest;
    }

    try {
      const listener = await needs.listenInGuest(guest.dial, where);
      const forward = { impID: ask.id, vmID: guest.vmID, holder, listener };

      // its end, for whatever reason, forgets it and gives the place back
      keepForward(forward, place);

      return forward;
    } finally {
      guest.end();
    }
  } catch (error) {
    place.giveBack();
    throw error;
  }
};
```

## Hard case: a client arrives as the imp goes to sleep

A guest's client connects to the listener, and the caller answers with an accept. In between, the
imp may have slept and woken, or another caller may have guessed the listener's ID.

```ts
const accept = async (
  ask: Ask,
  holder: string,
  listenerID: string,
  client: number,
): Promise<Connection | Refused> => {
  const forward = forwards.get(listenerID);

  if (forward?.impID !== ask.id || forward.holder !== holder) {
    return buildRefused('NOT_FOUND', 'you have no such listener in this imp');
  }

  // "wait" never wakes, and lets a checkpoint that is under way end first
  return openCounted(ask, 'wait', (guest) =>
    guest.vmID === forward.vmID
      ? needs.acceptFromGuest(guest.dial, listenerID, client)
      : Promise.resolve(buildRefused('NOT_FOUND', 'the imp slept or booted again; listen again')),
  );
};
```

The caller's socket for the listener closes with code 4000, "lost". The CLI then waits until the imp
runs, which it hears from the event stream, and listens again. impd doesn't do that by itself: a
listener that woke its imp would keep every imp with a reverse forward awake.

## What it keeps

It declares one route and `open`. It has no procedure, table, hook, loop or stored work. In memory
it has the open sockets, the places taken for each imp ID, and the forwards. The closing that its
`open` returns ends every socket with code 1012, "restarting",
[before any imp sleeps](../core/start-and-stop.md#stop).

## The way in

`/tunnel` is a [`SocketRoute`](../core/public-api.md#what-a-part-gives-the-server) for one
connection, on the `api` listener. Its `answersWithin` is in hours, as a tunnel may stay open that
long. Its messages stay as they are in the API contract, and the first one says `open`, `listen` or
`accept`. The route finds the caller with `findCaller`, turns the name into an ID, and passes
`checkImp(caller, { scope: 'exec' })` as the check of each call. No ticket opens one. A refusal is
an `error` message, and then the socket closes with 1000.

| Close code | Means                                                | What the caller does            |
| ---------- | ---------------------------------------------------- | ------------------------------- |
| 1000       | the connection ended on one side                     | nothing                         |
| 1002       | a bad message, or a frame past the window            | nothing; it is a client's fault |
| 1008       | the credential was removed                           | sign in again                   |
| 1012       | impd is restarting                                   | open again                      |
| 4000       | the guest is gone: it slept, stopped or booted again | wait for the imp, or open again |

An agent sees `uses.tunnel` on the imp, which says that a tunnel keeps it awake. A refusal past a
limit is `TUNNEL_LIMIT`, with the limit and what counts against it.

## Constraints

- An imp has at most 256 tunnels, listeners and accepted connections, counted by its ID. An imp made
  again under the same name starts at zero.
- A listener has at most 64 connections at once.
- The target of `open` is always the guest's own loopback, so a tunnel reaches no other guest and no
  port of the host.
- Only the caller that listened may accept. Anyone else gets the answer for a missing listener.
- The caller's rights are decided when a socket opens. When a credential goes, all its sockets
  close.
- Each side may send 1 MiB before the other has read it. A client that sends a frame past that is
  cut off.
- Each `open` and `listen` writes an audit row, `tunnel:<port>` or `reverse:<where>`, a refused one
  too. An accept writes none, since its listen has one.
- A listener that opens after its client left is closed at once.

## What can arrive in the middle

| Event                     | While it opens                                    | A connection                     | A listener                |
| ------------------------- | ------------------------------------------------- | -------------------------------- | ------------------------- |
| impd is killed            | nothing is left                                   | gone; the guest sees its end     | gone; the guest closes it |
| the guest dies            | the open fails                                    | closes with 4000                 | closes with 4000          |
| idle sleep                | can't begin: the use is counted before the wake   | can't begin while it is open     | closes with 4000          |
| a stop somebody asked for | the open fails                                    | closes with 4000                 | closes with 4000          |
| a checkpoint              | an open waits for its end                         | pauses with the guest            | goes on; an accept waits  |
| the imp is claimed        | the claim's refusal                               | the stop after the claim ends it | the same                  |
| the client leaves         | a wake that began goes on, and the dial is closed | the use ends                     | closed in the guest       |

## Today's behaviour

| Behaviour                                      | Here                        | Test                                                                                    |
| ---------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------- |
| a tunnel counts as one before its wake         | kept                        | "it counts a tunnel as a tunnel, not an exec, from before its wake"                     |
| a listener takes a place                       | kept                        | "it refuses a listen past the tunnel limit of its imp, since a listener holds a tunnel" |
| only the caller that listened may accept       | kept                        | "it refuses an accept from another caller with NOT_FOUND"                               |
| the count is by imp ID                         | kept                        | "it counts the limit by imp id, so an imp recreated under the same name starts at zero" |
| a lost listener differs from a closed one      | kept                        | "it ends the forward as lost when its guest listener ends"                              |
| a listener lets its imp sleep                  | kept, and now a rule        | the builder writes "it lets an imp with an idle listener sleep"                         |
| an accept meets another VM than the listener's | refused by comparing `vmID` | the builder writes "it refuses an accept after the imp woke again"                      |

## Builder decides

- how frames and windows are kept, and which part of that is shared with
  [`features/ssh`](../features/ssh.md) in the driver

## Designer's calls

- An accept waits for a change that is under way. Turned down: refusing at once, which would drop a
  client for the length of a checkpoint.
- Accepted risk: a caller whose rights shrink keeps the tunnel it has. An operator ends it by
  removing the credential.

## Done when

- [ ] "it keeps an imp awake for a tunnel, and not for a listener"
- [ ] "it gives a place back however an open ends"
- [ ] "it refuses an accept after the imp woke again"
- [ ] "it accepts a client once a checkpoint has ended"
- [ ] "it closes a lost listener with 4000 and one that its caller closed with 1000"
- [ ] "it reaches only the guest's loopback"
- [ ] "it counts an accepted connection against the 256 of its imp"
- [ ] "it closes the sockets of a credential that goes, with 1008"
- [ ] "it writes an audit row for each open and listen, a refused one too, and none for an accept"
