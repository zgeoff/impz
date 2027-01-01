# Which port forwards keep an imp awake?

When you forward a local port into an imp, each connection wakes the imp and keeps it awake until
the connection ends. A reverse forward lets a program in the imp connect back to you. Opening its
listener wakes the imp, but an idle listener lets it sleep. Accepting a client keeps the imp awake
from the start of the wait until the connection ends.

## When a reverse connection waits

```mermaid
sequenceDiagram
  participant CLI
  participant impd
  participant Guest
  CLI->>impd: Listen
  impd->>Guest: Wake if needed and listen
  Guest-->>impd: A client is waiting
  impd-->>CLI: Offer the client
  CLI->>impd: Accept on a separate socket
  impd->>impd: Wait for the imp’s turn
  alt The same VM still owns the listener
    impd->>Guest: Accept the client
  else The listener is gone
    impd-->>CLI: Refuse the accept
  end
```

A waiting guest client alone adds nothing to `uses.tunnel`. When you accept, impd counts a use
before waiting for the imp’s turn, so a later idle check cannot put the imp to sleep. An accept
never wakes a sleeping imp.

After a wait, such as for a checkpoint, impd checks that the listener still belongs to the original
VM. When it doesn't, you get `NOT_FOUND`. Each listener gets a fresh handle because a replacement VM
can reuse a guest listener ID.

If you disconnect during the wait, impd cancels the request and releases the use. If the guest
answers too late, impd closes the new connection. Closing the listener leaves each accepted
connection on its own socket with its own use.

When the imp sleeps, the CLI loses the listener and waits until the imp runs again to reopen it.
Waking the imp to replace an idle listener would defeat idle sleep.

## Who can connect

Use the API listener for `/tunnel`. You cannot open it through the in-process dispatcher. Without a
valid bearer token or an authorised tailnet identity, you get HTTP 401 before the WebSocket opens.
An exec ticket or a dashboard cookie cannot open a tunnel.

On the first request on each socket, impd checks that the caller may run commands in the imp now. A
caller who sees the imp but may not run commands gets `FORBIDDEN` before impd looks for a listener.
An imp that the caller can't see gives the same `NOT_FOUND` as an absent one. After any wait for the
imp, impd checks again. A forward reaches only the guest’s loopback interface.

A hidden claim gives the same reply as an absent imp. If a visible claim, or a move that hides the
imp, blocks a forward, reverse listen, or accept, impd sends the owner's refusal. Recording a claim
leaves established connections and listeners open. Stopping the guest ends them.

To accept a reverse connection, use the principal and credential that opened the listener. With
permission to run commands but a different identity or credential, you get `NOT_FOUND`.

If you connect from a tagged tailnet node, you need a stable node ID for reverse forwarding because
another node can reuse the same name. Without a stable ID, you can still forward a local port into
an imp, but you get `FORBIDDEN` on listen and `NOT_FOUND` on accept. Impd refuses the listener
before waking the guest.

If you narrow a caller’s grants, existing connections stay open. Remove the credential to close all
its sockets.

Run `impz audit --kind api` to find each forward and reverse listen, including a refused attempt.
Look for `tunnel:<port>` or `reverse:<port or path>`. An accept shares its listener’s audit row.

## How to read the limits

Each imp ID has 256 places for connections and listeners. Each listener has 64 places for clients. A
pending accept takes a place in both counts until failure or close. An idle listener takes one imp
place but adds nothing to `uses.tunnel`.

When a listener is full, impd takes and closes new guest clients without offering them to you. If
you try to accept an offered client after either limit fills, you get `TUNNEL_LIMIT` before impd
takes the client.

Follow the [tunnel protocol](../../../../../libs/api/src/protocols/tunnel-client-message-schema.ts)
for the opening messages, errors and acknowledgements. Each side can send 1 MiB before it needs an
acknowledgement. A sender can cross that boundary by one frame of up to 64 KiB. Impd rejects a
larger frame or more than 1 MiB plus 64 KiB of unacknowledged input.

## When a socket ends

| Close code | What the caller sees                                                                |
| ---------- | ----------------------------------------------------------------------------------- |
| 1000       | The connection ended normally, or impd sent an error message and closed the socket. |
| 1002       | The caller sent an invalid message or exceeded the window.                          |
| 1008       | The operator removed the credential.                                                |
| 1012       | Impd closed the socket for a restart. The CLI retries a reverse forward.            |
| 4000       | The caller lost the guest connection or listener.                                   |

## Done when

A ticked line names the test that proves it, with a path that starts in `services/daemon/src/`.
After a checkpoint, impd accepts the waiting client only if the original VM still owns the listener.
Impd closes the socket with `4000` when it loses the guest listener. The caller closes its socket
with `1000` for a normal close. For a forward `open`, impd dials only the guest's loopback
interface.

- [x] A tunnel keeps an imp awake, and a listener does not:
      `it keeps an imp awake while a tunnel to it is open, and sleeps it after` and
      `it keeps an imp awake while a relay of a reverse forward is open, and not for its listener`
      in `impd/create-activity-loop.test.ts`
- [x] A place comes back however an open ends:
      `it gives back every place of an $type that the guest refuses`, `… that fails`,
      `… whose client leaves while it opens`, `… that its client closes`,
      `… whose client sends a bad message`, `… that the guest ends` and
      `… whose guest connection breaks` in `features/tunnels/tunnel-session.test.ts`
- [x] An accept is refused after the imp woke again: `it refuses an accept after the imp woke again`
      and `it refuses an accept when a restore replaces the VM ahead of it` in
      `features/tunnels/create-tunnels.test.ts`
- [x] A client is accepted once a checkpoint has ended:
      `it waits for the checkpoint before accepting the client and audits only the listen` in
      `features/tunnels/create-tunnels.test.ts`
- [x] A lost listener closes with 4000, and one that its caller closed with 1000:
      `it ends the caller’s listener with 1000 and an idle guest’s lost listener with 4000` in
      `features/tunnels/create-tunnels.test.ts`
- [x] An open reaches only the guest's loopback:
      `it dials the port on the guest loopback for an open` in
      `features/tunnels/tunnel-session.test.ts`
- [x] An accepted connection counts against the 256 of its imp:
      `it counts every relay against the tunnel limit of its imp` and
      `it refuses the 257th tunnel to an imp under the default limit` in
      `features/tunnels/tunnel-session.test.ts`
- [x] The sockets of a credential that goes close with 1008:
      `it closes every tunnel socket for a removed credential with 1008, and its guest connection`
      in `features/tunnels/create-tunnels.test.ts`
- [x] Each open and listen writes an audit row, a refused one too, and an accept writes none:
      `it audits a tunnel open as the token, with the imp and the port` and
      `it audits refused opens and listens once each and skips accepts` in
      `features/tunnels/create-tunnels.test.ts`
