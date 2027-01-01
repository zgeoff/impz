# How does an imp get a name of its own on the tailnet?

Read this before you change who may take or remove a Tailscale name, or to find out why an imp has
none.

With `IMP_TAILNET_NAMES=1`, `https://<prefix><label>.<tailnet>.ts.net` reaches the imp, and
Tailscale holds the certificate. The name is a Tailscale service, which any host of the tailnet
could take. impd writes its host ID into the comment of each service it makes, and changes only the
services that carry that ID and the tag `tag:imp-svc`. Tailscale's API has no conditional write, so
impd still overwrites a service that somebody makes between its last read and its write.

## One socket for each imp

tailscaled sends the requests for one name to one Unix socket, so the socket stands for one imp,
whatever `Host` a client sends. The [wake proxy](../../services/wake-proxy/DESIGN.md) serves the
socket and wakes the imp.

The socket's path is a hash of the imp's ID and its service. An old serve entry can't reach a new
imp that takes the same name, because the new imp has another path. After an imp changes its
project, a request that is still on the old socket gets 404. While a move sends an imp, a request
gets 503 with `Retry-After`, because the imp comes back on one of the two hosts.

## One pass at a time

A pass compares the imps, the services of the tailnet and what tailscaled serves on this host. It
runs when impd starts, every 10 minutes, and after an imp appears, leaves, changes its name or comes
out of a claim. The start of impd, a create and a wake don't wait for a pass, so an outage of
Tailscale holds none of them up. Only a hand-over waits, for 20 seconds at most.

To take a name, a pass opens the socket, reads the service again, writes the service with the host
ID, and then points tailscaled at the socket. A restart in the middle needs no clean-up: the next
pass reads the owner from Tailscale's own record and goes on.

To remove a name, a pass reads the service and then the imps again first, and leaves the service
when an imp has the name now. It clears the serve entry, and removes the service if it still carries
this host's ID.

| When                                         | A pass                                                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Somebody has claimed the imp, as a move does | writes nothing for it, and takes nothing away: the imp is still this host's until the move hides it |
| Another owner has the service                | never writes it                                                                                     |
| Tailscale's API gives no answer              | takes no name and removes none, but clears an entry at a slot port                                  |
| tailscaled gives no answer                   | changes nothing                                                                                     |
| impd stops                                   | ends before its next change                                                                         |

An entry at a slot port comes from an impd that served names without sockets. A pass clears it even
in an outage, because another imp may have that slot now.

## Handing a name over

Two hosts can't both have a name. Moves calls `releaseName` after the commit that hides the imp, and
before each answer that tells the new host the imp moved. The call removes the name as a pass does.
After a restart impd no longer knows which name the imp had, so the call runs a full pass, which
removes each service that no imp has.

The call gives up waiting after 20 seconds, logs a warning and returns, because the hand-over has
happened. The next pass removes what is left.

## What an operator reads

`impz info` shows how many names are live, and each imp that has none with the reason. The reason
says what to do when impd knows it. On a host with no imps, only the log tells of an outage that
keeps old names from being removed. When the feature is off, impd leaves the services it made on the
tailnet as they are.

## Done when

A ticked line names the test that proves it, with a path that starts in `services/daemon/`.

- [x] When Tailscale answers within the 20 seconds, a name goes before the hand-over is answered,
      and a second call for the same imp is safe:
      `it lets a name go before the hand-over is answered` and
      `it takes the name of an imp away before the host that takes the imp hears that it may` in
      `src/features/tailnet-names/create-tailnet-names.test.ts`
- [x] A pass that began before the hand-over doesn't put the name back:
      `it puts no name back for an imp that was handed over` in
      `src/features/tailnet-names/create-tailnet-names.test.ts`
- [x] A moving imp answers 503 on its tailnet name:
      `it answers 503 for a moving imp on its tailnet name` in
      `src/features/tailnet-names/serve-tailnet-sockets.test.ts`
- [x] A new impd goes on after a kill at each step of taking a name:
      `it goes on after a kill at each step of taking a name: $step` in
      `src/features/tailnet-names/create-tailnet-names.test.ts`
- ~~On the [test tailnet](../../../../../docs/runbooks/e2e-tailnet.md#the-test-tailnet), an imp
  answers at its own name, which wakes it and goes with it:
  `it answers at its own tailnet name, which wakes it and goes with it` in
  `e2e/journey-tailscale-names.test.ts`.~~ Struck as a condition of this release, because no
  workflow can run it: the test tailnet's keys are in the owner's vault. After the upgrade, the
  owner checks an imp's tailnet name on each host.
