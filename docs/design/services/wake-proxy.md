# The wake proxy

A web request reaches an imp by its name, as in `http://web.imp.localhost:<port>/`, or by the imp's
own port on the host. A sleeping imp wakes and a stopped one starts, and the answer says how long
that took. A running imp answers with no wait.

The proxy opens the plain address and the ports itself. Three features give an imp other ways in,
and hand each request to this service:

| Who uses it                                       | For what                                     |
| ------------------------------------------------- | -------------------------------------------- |
| [HTTPS](../features/https.md)                     | `listen` with a certificate, and `findLabel` |
| [Tailscale names](../features/tailnet-names.md)   | `listen` on a socket                         |
| [public exposure](../features/public-exposure.md) | `findKnownLabel` for a public host name      |

A way in uses the types in
[`services/wake-proxy`](../../../services/daemon/src/services/wake-proxy/types.ts). For each
request, it hands the proxy a `ProxyRoute`: an imp, impd's own API, or a refusal.

`listen`, `findLabel`, `findKnownLabel` and `redeemPeer` go to other parts through the
[feature list](../core/features-and-wiring.md#the-list). The proxy checks no password and counts no
limit: a way in that has them hands over the refusal, and the proxy writes its page.

## One request

```ts
const sendToImp = async (
  request: Request,
  route: ImpRoute,
  forward: Forward,
): Promise<Response | undefined> => {
  const lease = new AbortController(); // fires when the imp gives up its slot
  const until = AbortSignal.any([lease.signal, ...(route.until ? [route.until] : [])]);
  const signal = AbortSignal.any([request.signal, until]);

  let guest: OpenedGuest | undefined;
  let endConnection: (() => void) | undefined;
  let forwarded = false;

  const release = runOnce(() => {
    try {
      guest?.end();
    } finally {
      route.release?.();
    }
  });

  const finish = () => {
    endConnection?.();
    release();
  };

  signal.addEventListener('abort', release, { once: true });

  try {
    // counts the use before any wait, so the imp can't fall asleep between here and the send
    const opened = signal.aborted
      ? signal.reason
      : await deps.imps.openGuest(route, signal).catch((error: unknown) => error);

    if (!isOpenedGuest(opened)) {
      return hasEnded(route) ? buildNotFoundPage(route) : buildWakeErrorPage(route, opened);
    }

    if (signal.aborted) {
      opened.end();

      return buildNotFoundPage(route);
    }

    guest = opened;

    const imp = guest.imp;

    endConnection = deps.addConnection({
      impID: imp.id,
      slot: imp.slot,
      cut: () => lease.abort(),
    });

    const port = route.service === null ? imp.httpPort : findServicePort(imp, route.service);

    if (imp.id !== route.id || port === undefined || !route.isStill(imp)) {
      return buildNotFoundPage(route);
    }

    if (route.service !== null) {
      const refusal = await waitForService({
        route,
        imp,
        service: route.service,
        port,
        signal,
      }).catch(() => buildServicePage('unchecked', route));

      if (refusal !== null) {
        return hasEnded(route) ? buildNotFoundPage(route) : refusal;
      }
    }

    if (signal.aborted) {
      return hasEnded(route) ? buildNotFoundPage(route) : buildStoppedPage(route, port);
    }

    const response = await forward(`${imp.ip}:${port}`, {
      release: finish,
      signal,
      until, // the client's own signal can't cut a WebSocket that is open
      wokeMs: guest.wokeMs,
      formatFailure: (reason) => `nothing answered on port ${port} (${reason})`,
      route,
    });

    forwarded = true;

    return response;
  } finally {
    if (!forwarded) {
      finish();
    }
  }
};

const waitForService = async (wait: ServiceWait): Promise<Response | null> => {
  const { route, imp, service, port, signal } = wait;

  const isListening = await deps.waitForPort(imp.ip, port, signal);

  if (signal.aborted) {
    return null;
  }

  if (!isListening) {
    return buildServicePage('not-listening', route);
  }

  // the address may have gone to another program during the wait
  const now = await deps.imps.readImp(imp.id);

  return now !== null && findServicePort(now, service) === port && route.isStill(now)
    ? null
    : buildServicePage('moved', route);
};

const hasEnded = (route: ImpRoute) => route.until?.aborted === true;
```

- The core writes the time of the request, since the use is opened with `isRequest`.
- `forward` reads the client's address from the socket. For an `api` route the proxy calls `forward`
  with impd's own address, and a request on a path that checks its caller gets a new peer handle.
- An abort ends the use at once. The connection ends later, when the transport has closed it, and
  `afterSlotFreed` waits for that.
- The proxy dials the guest's address itself. The guest's agent takes no part.
- A client that leaves ends its request to the imp, and never the wake.
- `release` is called once, however the request ends, also when a step throws.

## Which imp a name reaches

A label is `name`, `name--project` or `service--name[--project]`. The proxy keeps a map from each
label to an imp's ID, built by one function from `listImps('shown')` and kept right by
`followImps('shown')`. Helpers and imps that are only staged are hidden, so no request reaches one.

- Compare whole labels, and never split one: a name may hold `--`.
- When the map has no such label, read the imps once more before the 404. The caller may have
  created the imp a moment ago. `findKnownLabel` leaves that read out. A stranger on the internet
  could otherwise time it to tell a private imp from no imp, or make impd read its imps over and
  over.
- `isStill` compares the label with the imp that answers, so a new project during a wake gives a 404
  and never another imp.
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

It adds its part to two answers that many parts give together:

- `listAddresses` gives, of kind `local`, `http://<label>.imp.localhost:<port>` for the imp and for
  each service that has a port. Of kind `tailnet`, it gives the imp's own port at the host's tailnet
  name.
- `readHostInfo` gives the `proxy` section.

It has no tables and no part of a copy. A loop syncs the ports with the imps every 30 seconds, to
try again a port that was taken. `afterImps` begins to follow and then does the full pass. `open`
starts the listeners, and its closing ends every connection.

## Headers and WebSockets

- impd's session cookies never reach an imp, though a browser sends them to every port of the host.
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
| a public visitor whose `by` is refused     | 404    | the page for "no such imp"                 |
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
| an open request    | it drops, and its use with it                    | `afterSlotFreed` ends it        | the connection stays open        | it is cut            |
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
| a service that moved gets nothing on its old port      | kept                                        | "it sends nothing to a service’s old port when the service changed while the request waited"              |
| the label is looked up in the database each time       | changed: a map, and `isStill` on the answer | "it answers 404 for a label that changed during the wake"                                                 |
| a wake that replaces the lease shuts the port          | changed: only its connections end           | "it keeps an imp’s port open while its lease is replaced"                                                 |
| a port that can't open is only logged                  | changed: host info names it too             | "it names a taken port in host info"                                                                      |

## Where it strains

- Hostname rules live in two places: the core keeps each name and address unique, and the proxy
  turns them into labels. Both use the one function that the API contract exports.
- The core's refusal of a claimed imp has no time in it. The proxy reads `retryAfterS` from the
  refusal's `data` and falls back to 30, so it never needs to know who owns a claim.

## Builder decides

- how the map is stored, the words of the pages, and how the adapter relays WebSockets

## Designer's calls and assumptions

- A connection that a requested sleep finds open is left as it is, as now. On real Firecracker it
  goes on after the next wake.
- The API is reached over loopback and not by a function call, because its WebSockets need its own
  server.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except the one in `services/daemon/e2e/`.

- ~~"it opens a running imp with no transaction" counts the statements of one request.~~ Struck,
  because each opening [writes when the imp was last used](../core/holding-an-imp.md), at its start
  and at its end. A request goes on when that write fails:
  `it serves a response even when the request activity write fails` in
  `services/wake-proxy/create-wake-proxy.test.ts`
- [x] The proxy itself adds no statement to that request:
      `it runs no statement of its own for a request to a running imp it knows` in
      `services/wake-proxy/create-wake-proxy.test.ts`
- [x] A name that changed during the wake is answered with 404:
      `it answers 404 for a label that changed during the wake` in
      `services/wake-proxy/create-wake-proxy.test.ts`
- [x] `it finds an imp that was created a moment ago` passes with the follower held back, in
      `services/wake-proxy/create-wake-proxy.test.ts`
- [x] `it ends every connection to a freed slot` passes for a name, a port and a Unix socket, in
      `services/wake-proxy/create-wake-proxy.test.ts`
- [x] `afterSlotFreed` returns only when the connections have ended:
      `it frees a slot only once the connection of a request it cut has closed` in
      `services/wake-proxy/create-imp-sender.test.ts`
- [x] `it keeps an imp’s port open while its lease is replaced` passes in
      `services/wake-proxy/create-wake-proxy.test.ts`. In `core/life/create-imp-commands.test.ts`,
      `it lets the egress rules and connections go when it releases a lease, and keeps the port and the certificate of the imp`
      passes too.
- [x] `it names a taken port in host info` passes, and the 30-second loop opens the port once it is
      free, in `services/wake-proxy/create-wake-proxy.test.ts`
- [x] The proxy's closing ends every connection:
      `it ends the connections of every way in when it stops` in
      `services/wake-proxy/create-wake-proxy.test.ts`
- [x] The listed tests that are kept pass against the new folder, in
      `services/wake-proxy/create-wake-proxy.test.ts`
- [x] A request whose wake throws is released: `it releases a public request whose wake throws` in
      `services/wake-proxy/create-imp-sender.test.ts`
- [x] `it sends nothing to an imp whose route ended during the wake` and
      `it cuts a request whose route ended while the port was awaited` pass in
      `services/wake-proxy/create-imp-sender.test.ts`
- [x] `it gives the API the address of the socket, whatever the client’s headers say` passes in
      `services/wake-proxy/create-wake-proxy.test.ts`
- [x] "it gives the URLs of each service that has a port":
      `it gives a service with a port a URL of its own, and leaves the imp’s as it was` in
      `features/guest-services/create-service-api.test.ts`
- ~~This part gives the imp's own port and its plain URL through `impFields`.~~ Struck, because the
  [imps API](../features/imps-api.md) builds both from the imp's own row and the proxy's ports, in
  `features/imps-api/create-base-views.ts`. So an answer has them even when a part's share is late.
- [x] On real Firecracker, an open WebSocket relays a message after a requested sleep and a wake, or
      was closed before the sleep. It never hangs:
      `it relays a message on an open WebSocket after a requested sleep and a wake` in
      `services/daemon/e2e/journey-sleep-websocket.test.ts`
