# The wake proxy

How does a web request find an imp by its name, wake it and reach its port?

You open `http://web.imp.localhost:<port>/`, or the port of the imp's own on the host. A sleeping
imp wakes and a stopped one starts, and the answer says how long that took. A running imp answers
with no wait.

The proxy opens the plain address and the ports itself. Three features give an imp other ways in,
and hand each request to this service:

| Who uses it                                       | For what                                     |
| ------------------------------------------------- | -------------------------------------------- |
| [HTTPS](../features/https.md)                     | `listen` with a certificate, and `findLabel` |
| [Tailscale names](../features/tailnet-names.md)   | `listen` on a socket                         |
| [public exposure](../features/public-exposure.md) | `findLabel` for a public host name           |

```ts
// what a way in hands to the proxy for each request
export type ProxyRoute =
  | {
      readonly kind: 'imp';
      readonly id: ImpID;
      readonly service: string | null; // null: the imp's own port
      readonly by: Check | 'impd'; // 'impd' costs a running imp no transaction
      readonly isStill: (imp: Imp) => boolean; // asked of the imp that answers; no gives a 404
      readonly visitor: 'tailnet' | 'public'; // a public one learns neither the name nor the port
      readonly dropsAuthorization: boolean;
      readonly keepsForwardedHost: boolean; // only a way in that Tailscale alone reaches says yes
      readonly until?: AbortSignal; // ends the request, however long it has run
      readonly release?: () => void; // called once, when the request has ended or was refused
    }
  | { readonly kind: 'api' } // impd's own API, on loopback
  | { readonly kind: 'answer'; readonly response: Response };

export interface ProxyListener {
  readonly port: number | null; // null for a Unix socket
  readonly close: (how: 'now' | 'after-requests') => Promise<void>;
}

export interface WakeProxy extends Feature {
  readonly listen: (at: ListenAt, pick: (request: Request) => Promise<ProxyRoute>) => ProxyListener;
  readonly findLabel: (
    label: string,
  ) => Promise<Pick<ImpRoute, 'id' | 'service' | 'isStill'> | null>;

  // the address of a caller that came through the proxy to the API; each handle works once
  readonly redeemPeer: (handle: string) => string | null;
}

export type ImpRoute = Extract<ProxyRoute, { readonly kind: 'imp' }>;

export type ListenAt =
  | {
      readonly hostname: string;
      readonly port: number;
      readonly tls?: { readonly key: string; readonly cert: string };
    }
  | { readonly unix: string };
```

`listen`, `findLabel` and `redeemPeer` go to other parts through the
[feature list](../core/features-and-wiring.md#the-list). A route has no case for passwords or
limits: a way in that has them answers with `answer`.

## One request

```ts
export interface WakeProxyNeeds {
  readonly imps: Pick<Imps, 'readImp' | 'listImps' | 'openGuest' | 'followImps'>;
  readonly forward: Forward; // adapter: HTTP and WebSockets to an address
  readonly waitForPort: (address: string, port: number, signal: AbortSignal) => Promise<boolean>;
}

type Forward = (
  request: Request,
  to: {
    readonly address: string;
    readonly port: number;
    readonly route: ImpRoute;
    readonly wokeMs: number | null;
  },
) => {
  readonly response: Promise<Response>;
  readonly ended: Promise<void>;
  readonly cut: () => void;
};

async function sendToImp(request: Request, route: ImpRoute): Promise<Response> {
  // counts the use before any wait, so the imp can't fall asleep between here and the send
  const guest = await needs.imps.openGuest(
    { id: route.id, by: route.by },
    { countAs: 'proxy', mode: 'wake' },
  );

  if (isRefused(guest)) {
    route.release?.();

    return buildRefusedPage(guest, route.visitor);
  }

  const finish = () => {
    guest.end();
    route.release?.();
  };

  const readPort = (imp: Imp | null) =>
    route.service === null ? imp?.httpPort : imp?.servicePorts[route.service];

  const port = readPort(guest.imp);

  if (port === undefined || !route.isStill(guest.imp)) {
    finish();

    return buildNotFoundPage(route.visitor);
  }

  if (route.service !== null) {
    const isListening = await needs.waitForPort(guest.lease.address, port, request.signal);

    // the address may have gone to another program during the wait
    const now = isListening ? readPort(await needs.imps.readImp(route.id)) : undefined;

    if (now !== port) {
      finish();

      return buildServicePage(isListening ? 'moved' : 'not-listening', route);
    }
  }

  const sent = needs.forward(request, {
    address: guest.lease.address,
    port,
    route,
    wokeMs: guest.wokeMs,
  });

  connections.add(guest.lease.leaseID, sent); // for afterSlotFreed
  void sent.ended.finally(finish);

  return sent.response;
}
```

- The core writes the time of the request, since the use is a `proxy` one.
- The proxy dials the guest's address itself. The guest's agent takes no part.
- A client that leaves ends its request to the imp, and never the wake.

## Which imp a name reaches

A label is `name`, `name--project` or `service--name[--project]`. The proxy keeps a map from each
label to an imp's ID, built by one function from `listImps('shown')` and kept right by
`followImps('shown')`. Helpers and imps that are only staged are hidden, so no request reaches one.

- Compare whole labels, and never split one: a name may hold `--`.
- When the map has no such label, read the imps once more before the 404. The caller may have
  created the imp a moment ago.
- `isStill` compares the label with the imp that answers, so a rename during a wake gives a 404 and
  never another imp.
- When two imps hold one label, neither gets the request.

Each imp also has a port of its own, `portBase` plus its slot. That listener holds the imp's ID, so
it can't reach the next owner of the slot.

## What it does as imps change

| The change                         | The proxy                                                             |
| ---------------------------------- | --------------------------------------------------------------------- |
| a new imp                          | adds its labels and opens its port                                    |
| a new name or project              | closes the port with its connections, then opens it for the new label |
| a service gets or loses an address | changes the map                                                       |
| removed or hidden                  | takes its labels out and closes its port                              |
| `afterSlotFreed`                   | ends every connection to that lease, whichever way it came in         |

One queue runs these changes, so a close always ends before the next open. `afterSlotFreed` returns
when the connections have ended, and the core gives the slot to nobody until then. An imp that keeps
its slot keeps its port open meanwhile, and a request waits for the imp's turn.

It has no tables and no part of a copy. A loop syncs the ports with the imps every 30 seconds, to
try again a port that was taken. `afterImps` begins to follow and then does the full pass. `open`
starts the listeners, and its closing ends every connection.

## Headers and WebSockets

- impd's session cookies never reach an imp. A browser sends them to every port of the host.
- A peer handle that a client sends is dropped. For the API, the proxy adds one that lasts 30
  seconds, works once and counts from loopback alone.
- For a `public` visitor, `X-Forwarded-For` comes from the socket, and the visitor's own forwarding
  headers are dropped.
- Requests go out with `connection: close`, or an idle socket would keep the guest awake. Bodies
  pass as they are: nothing is decompressed, and no redirect is followed.
- A silent answer has no limit. The client's own deadline ends it.
- The socket to the imp opens first, within 10 seconds, so a failure is still a page. Messages that
  the imp sends early are kept and sent first. A client more than 16 MiB behind is closed with 1013.

## Answers

| Why                                        | Status | For the client                             |
| ------------------------------------------ | ------ | ------------------------------------------ |
| no such label, or the label moved          | 404    | how a name is written                      |
| a claimed imp, such as one that is moving  | 503    | the claim's words, and `Retry-After: 30`   |
| the imp can't start                        | 503    | the refusal's words                        |
| a service doesn't listen within 30 s       | 503    | `Retry-After: 5`, and how to read its logs |
| a service got another port during the wait | 503    | `Retry-After: 0`                           |
| nothing answers on the port                | 502    | the port                                   |

A `public` visitor gets the status with fixed words. Host info has a `proxy` section with each port
that couldn't be opened, the imp it belongs to and the error, so an agent can free the port or move
`portBase`. The next pass opens it.

## What happens when

| In the middle of…  | impd is killed                                   | the imp is destroyed            | a requested sleep                | impd stops           |
| ------------------ | ------------------------------------------------ | ------------------------------- | -------------------------------- | -------------------- |
| a wait for a wake  | the client's connection drops; the wake finishes | 404                             | the request waits, then wakes it | the connection drops |
| an open request    | it drops, and its use with it                    | `afterSlotFreed` ends it        | the connection is left as it is  | it is cut            |
| a change of a port | the next start builds all ports from the imps    | the queue runs the removal last | nothing                          | the queue ends first |

An idle sleep never meets an open request, because the use is counted. The proxy stores nothing, so
a crash needs no repair.

## Behaviour kept and changed

| Behaviour                                              | Here                                        | Test                                                                                                      |
| ------------------------------------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| a wake says how long it took                           | kept                                        | "it wakes a sleeping imp and says how long the wake took"                                                 |
| a new `httpPort` works for the next request            | kept                                        | "it sends the next request to the port that an update of the imp set"                                     |
| WebSockets keep their frames, codes and early messages | kept                                        | "it relays an early greeting, then text and binary of each frame length…"                                 |
| no request reaches the slot's next imp                 | kept, by ID                                 | "it answers 404 on the slot listener of a destroyed imp, and the imp that takes its slot sees no request" |
| a service that moved gets nothing on its old port      | kept                                        | "it sends nothing to a service's old port when the service changed while the request waited"              |
| the label is looked up in the database each time       | changed: a map, and `isStill` on the answer | the builder writes "it answers 404 for a name that changed during the wake"                               |
| a wake that replaces the lease shuts the port          | changed: only its connections end           | the builder writes "it keeps an imp's port open while its lease is replaced"                              |
| a port that can't open is only logged                  | changed: host info names it too             | the builder writes "it names a taken port in host info"                                                   |

## Where it strains

- Hostname rules live in two places: the core keeps each name and address unique, and the proxy
  turns them into labels. Both use the one function that the API contract exports.
- The core's refusal of a claimed imp has no time in it. The proxy reads `retryAfterS` from the
  refusal's `data` and falls back to 30, so it needs to know no owner of a claim.

## Builder decides

- how the map is stored, the words of the pages, and how the adapter relays WebSockets

## Designer's calls and assumptions

- A connection that a requested sleep finds open is left as it is, as now. It may go on after the
  next wake. Check this on real Firecracker first. When it hangs, end such connections as
  `afterSlotFreed` does.
- The API is reached over loopback and not by a function call, because its WebSockets need its own
  server.

## Done when

- [ ] "it opens a running imp with no transaction" counts the statements of one request.
- [ ] "it answers 404 for a name that changed during the wake" passes.
- [ ] "it finds an imp that was created a moment ago" passes with the follower held back.
- [ ] "it ends every connection to a freed slot" passes for a name, a port and a Unix socket.
- [ ] "it keeps an imp's port open while its lease is replaced" passes.
- [ ] "it names a taken port in host info" passes, and the port opens once it is free.
- [ ] The listed tests that are kept pass against the new folder.
- [ ] On real Firecracker: an open WebSocket goes on after a requested sleep and a wake, or is
      ended.
