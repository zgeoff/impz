# More than one host

When you run impz on more than one host, log in to each host with `impz login`, then place new imps,
list them all, or move one with the commands below.

Each imp host runs its own impd, with its own imps, images, networks, tokens and secrets. The CLI
saves each host (`impz login`, `impz host ls`, [configuration](./configuration.md#cli)) and calls
one host at a time: the current host, or the one `--host` names. Three commands reach more than one.
`impz new --place` creates an imp on the host that scores the most free RAM, or on the next one when
that host turns the boot away. `impz ls --all` lists the imps on all of them. `impz move` checks
that the source and the target trust each other, then asks the source to move the imp over the
tailnet: a stopped one cold, a sleeping one with its memory.
[Moves](../architecture/storage/moves.md) covers the protocol and the tickets.

Placement and `impz ls --all` run in the CLI, never in impd. Each saved host has its own token, and
no impd holds another's, so the API of each impd stays one host's. The dashboard shows one host.

## Trusting a host

A host trusts another when it stores the other's public key under a name. Each host holds its own
trust list. Trust moves nothing by itself. A move needs each of its two hosts to trust the other,
because the source signs each request to the target, and the target signs each answer.

Each impd makes an Ed25519 key of its own at its first start, in `<data>/identity/host-key.pem`. The
key is not the credential broker's key. `impz host key` prints its public half as a JWK, whose `kid`
is the host's issuer, `host:` and the host ID.

To make `big-box` trust `small`, move small's key document to big-box yourself, then compare:

```sh
impz --host small host key | impz --host big-box host trust small --key -
```

`impz host trust` prints the issuer and the thumbprint on stderr before it calls impd, from the
document it is about to send. Read both on small with `impz --host small host key`, which prints
them on stderr too. The thumbprint (RFC 7638, SHA-256) covers the key and not the `kid`, so compare
the issuer as well. The CLI never fetches a key from a peer, so `host trust` sends no saved token to
another host.

| Command                                                        | What it does                                                                                                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `impz host key`                                                | Prints this host's key document; `--json` adds the issuer and thumbprint                                                                                                                          |
| `impz host trust <name> --key <file> [--url <url>] [--grants]` | Trusts the key in the file, or in stdin for `-`, under `<name>`, with the URL that a move to the host goes to, and with `--grants` keeps the grants of an imp that the host moves here over a set |
| `impz host untrust <name>`                                     | Removes the host                                                                                                                                                                                  |
| `impz host trusted`                                            | Lists each trusted host with the thumbprint of its key, its URL and whether it keeps grants                                                                                                       |

- A name is 1 to 63 characters of lowercase letters, digits, `.`, `_` and `-`.
- Trusting the same name, key and URL again sets `--grants` to what the call says and changes
  nothing else, so a call without `--grants` turns it off. A name that holds another key or another
  URL, or an issuer that another name holds, fails with `CONFLICT`: untrust first. A key rotation is
  not built yet.
- For moves, on both hosts give `--url` the other host's impd address on the tailnet, such as
  `http://100.64.0.7:7070`. The source calls the target to open the move, and the target reads the
  set from the source. Write a bare http or https origin. impd refuses a move to a URL that is not a
  literal tailnet address, and to a host trusted with no URL.
- A host refuses to trust its own key.
- A key document has exactly `kty`, `crv`, `x`, `alg`, `use` and `kid`. A private `d`, another
  member, another key type, or an `x` that is not the unpadded base64url of 32 bytes is refused.
- `trust` and `untrust` need a `manage` token with no imp patterns, and leave a row in the API audit
  log: `trust` records the name and the issuer, and `untrust` the name. `host trusted` needs `read`
  on the host, and `host key` any token.
- An impd upgraded from a release that let one key stand under several issuers removes those trust
  rows when it starts, since an issuer must name one host. Trust each such host again.
- A restore onto a new host brings no trust. The new host has a new ID and a new key, so every peer
  has to trust it again, and it has to trust each peer.
- A restore of the database onto the same host brings back the trust list as of the copy
  ([operations](./operations.md#restore)).

The commands need an impd with the `hostTrust` feature, and a move needs `signedMoves` on both hosts
and `moveSets` on the source. `--grants` needs the `trustGrants` feature on the host that trusts:
against an older impd the CLI refuses it and sends nothing. An older impd that receives a set
restores no grant.

## Placement

```sh
impz new dev --place                  # on the saved host with the most free RAM
impz new dev --place --image myapp    # only hosts that have myapp
impz new dev --place --json           # { "host": "big-box", "imp": { … } }
```

`--place` asks every saved host at once, with 5 s for each to answer, then drops each host that
would refuse the create:

| Dropped when                                                                       | Why                                                    |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------ |
| It does not answer, or refuses the token                                           | Nothing is known about it                              |
| Its token lacks `manage` scope, or its imp patterns do not cover the name          | impd would answer `FORBIDDEN`                          |
| Its token has imp patterns and the create has no name, `--public` or `--net`       | impd refuses each for a limited token                  |
| Its RAM budget is below the memory: `--memory`, else the host's default            | The governor never admits it                           |
| Its storage is low: free space under twice `IMP_DISK_RESERVE_GIB`                  | A new disk would soon reach the reserve                |
| It has fewer cores than `--cpu-limit`                                              | impd refuses the limit                                 |
| It lacks the image: `--image`, else the host's default image                       | Images are per host; impd never pulls one for a create |
| It cannot enforce a `public`, `box` or `none` policy (`--policy`), as without nft  | impd answers `PRECONDITION_FAILED`                     |
| Its impd predates the `public` policy, for `--policy public`                       | It would refuse the mode                               |
| It lacks a network that `--net` names                                              | Networks are per host                                  |
| Its impd is older than placement: it does not report its defaults in `system.info` | Upgrade it, or name the host with `--host`             |

Each dropped host gets one line on stderr, `imp: <host>: skipped: <why>`. The rest are ranked by
free RAM, and a tie goes to the host first in name order:

```text
free = ramBudgetMib - ramUsedMib - ramReservedMib
       - (ramSleepingMib - ramPrioritySleepingMib)
       - max(ramPriorityKeptMib, ramPrioritySleepingMib)
```

`ramSleepingMib` is the memory of every sleeping imp on the host, since any request to a sleeper
wakes it. An imp that is waking counts in `ramReservedMib` in its place. `ramPriorityKeptMib` is the
[priority RAM](../architecture/guests/memory.md#huge-pages-and-priority-ram) that the host's
priority imps leave unused, which the governor never admits another imp into.
`ramPrioritySleepingMib` is the part of `ramSleepingMib` that sleeping priority imps hold. A
sleeping priority imp wakes into the kept RAM, so the score counts only the larger of
`ramPriorityKeptMib` and `ramPrioritySleepingMib`.

impd does not report its priority patterns, so the CLI scores every host as if the new imp is not a
priority imp. A priority imp can then rank a host too low, but the CLI still tries that host when
each host above it refuses for RAM. When a host's impd does not report `ramSleepingMib`,
`ramPriorityKeptMib` or `ramPrioritySleepingMib`, the CLI counts that number as 0. The score does
not count the idle imps the governor could put to sleep to make room, so it errs low on a busy host.
`impz info --json` shows each number.

The CLI creates on the first host. When that host's governor turns the boot away
(`RAM_BUDGET_EXCEEDED`), impd removes the imp before it answers, and the CLI tries the next host.
Any other failure ends placement with that host's error, a lost connection too: the imp may exist
there. So a placement never leaves two imps. A failure after the create, in the trust warnings for
`--net` or the expose for `--public`, says `<imp> was created on <host>; <error>` and exits 1. With
`--json` the CLI still writes `{ "host", "imp", "error" }`.

When a saved host already has the name, placement stops before any create, so it adds no second imp
by a name it can see, and `impz ls --all` stays clear. This check is best effort: a host that does
not answer, or a token whose imp patterns hide the imp, can still hold the name. impd checks the
name only on its own host.

The ranking is a snapshot. Two `--place` calls at the same moment can pick the same host; its
governor still holds the budget, and the second create moves on to the next host if it must.

`--place` takes the saved hosts alone: `--host` with it is a usage error, and `IMP_URL`, `IMP_HOST`
and `IMP_TOKEN` have no effect on it.

### Placement limits

- Names are unique per host, not across hosts. Placement refuses a name it sees elsewhere, but an
  `impz new` with `--host`, or an imp on a host that did not answer, can make a second one.
- Placement does not move an imp later. An imp stays on the host that created it until an
  [`impz move`](#moves).
- The dashboard and the API show one host each.

## One view

```sh
impz ls --all          # HOST, then the columns of imp ls, for every saved host
impz ls --all --json   # { "imps": [{ "host": "big-box", … }], "errors": [{ "host", "message" }] }
```

`impz ls --all` asks every saved host at once, with 5 s for each. It prints what came back, then one
line on stderr for each host that failed, `imp: <host>: <error>`. With `--json` it writes the whole
object, `errors` included, whatever the hosts answered, so a script reads one answer. A usage error
(exit 2), such as no saved host at all, writes no JSON.

| Exit code | Meaning                                              |
| --------- | ---------------------------------------------------- |
| 0         | Every saved host answered                            |
| 3         | Some hosts answered and some did not: a partial list |
| 1         | No host answered                                     |
| 2         | A usage error, such as `--all` with `--host`         |

Plain `impz ls` stays one host, and its output does not change. Like `--place`, `--all` reads the
saved hosts alone: `--host` with it is a usage error, and `IMP_URL`, `IMP_HOST` and `IMP_TOKEN` have
no effect on it.

Each host lists the imps its saved token may see. A token with imp patterns ([tokens](./tokens.md))
sees only the imps that match, so an imp missing from a host's rows can be one that the token's
scope hides, not one that is absent.

During a [move](#moves) the imp shows on both hosts, and the NOTE column says which side each row
is:

| Mark        | Where      | Until                                                  |
| ----------- | ---------- | ------------------------------------------------------ |
| `sending`   | The source | The target's accept, an abort, or a failed start       |
| `moved`     | The source | The target's `done`, when the source destroys its copy |
| `receiving` | The target | The commit, when the mark comes off, or an abort       |

## Moves

```sh
impz move dev big-box            # dev, running or stopped, from the current host to the saved host big-box
impz move dev big-box            # dev, sleeping: with its memory, when big-box can load it
impz move dev big-box --stop     # stop it first if it runs or sleeps, ending its leases: a cold move
impz --host small move dev big-box   # from a host other than the current one
```

Before it calls any host, `impz move` checks that each host trusts the other, and prints the
`impz host trust` commands for each missing side, and `impz host untrust` first for a host that
holds another key under the other's issuer. The check asks each host whether it trusts the other's
key, so the token that may move the one imp is enough for it. Trust each host once, with its URL, as
[Trusting a host](#trusting-a-host) says. The CLI needs a saved host on both sides, and a `manage`
token for the imp on the source. `impz move` refuses a source whose impd does not report `moveSets`:
upgrade both hosts to the same release first. A move goes in five steps:

1. The source stops the imp if it runs, marks it `sending`, and asks the target to open the move.
2. The target checks that it has no imp with the same host label and room for the imp's data, then
   answers with a ticket.
3. The source publishes the imp's disk, its checkpoints and, for a sleeping imp, its memory as an
   artifact set. The target fetches the set and writes an imp of the same ID, marked `receiving`.
4. The target accepts. The source records the move, marks its copy `moved`, removes the imp's
   per-imp tailnet name, and answers `moved`.
5. The target commits its copy, and tells the source, which destroys its own.

`moves.send` waits for the commit. A host with [`IMP_MOVE_SETS`](./configuration.md) set to `false`
refuses every move, as the source and as the target. The source aborts a move that the target does
not start reading within 30 minutes.

A move keeps no lease. It keeps the imp's grants only when the target trusts the source with
`--grants` (`impz host trust <name> --key <file> --grants`, with the same `--url` as before when the
host has one), because the call that moves an imp goes to the source alone, and nobody on the target
has agreed to it. Without `--grants` the target keeps no grant and logs each one as `not kept`:
grant the imp's secrets again on the target. With `--grants` the target matches each grant to its
own secret by name, so a plain grant lands on whatever secret of that name the target holds, even
one that reaches more hosts than the source's secret did. It skips a grant whose secret it lacks,
and a scoped grant whose GitHub App secret differs from the source's, and logs each as `not kept`.
Grant that secret again on the target. Pass `--grants` only for a host whose secret names mean the
same as yours, and whose imps you let bring their grants here. A grant stays visible in
`impz grants` on the target, and you can revoke it there.

`impz explain <name>` shows a move on a `move` line, while the move holds the imp and after it
aborts. On the source, the line reads
`ticket <id>, phase <phase>, outcome <moved|aborted|pending>, to <host>`. The outcome stays
`pending` until the target accepts or the source aborts. On the target, the staged copy's line reads
`receiving from <host> (ticket <id>)`. Each line names the other host by its issuer.

`impz ls` shows the mark in the NOTE column, and in `--json` as `move`. A marked imp does not start,
wake, stop, sleep, change or go away: each call by name fails fast with `409 MOVING` and
`Retry-After: 30`. A request to its URL gets `503` with `Retry-After: 30`, and an SSH login an error
with exit status 255. So neither host can wake the imp while both hold it. On the source, a move
holds no lock on storage for its length: other imps, backups and `impz gc` go on. On the target,
`impz gc` waits for the receive, as it does for a backup.

### What a move keeps

| Kept                                                           | Not kept                                                                    |
| -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| The ID and the name                                            | The slot, the guest address and the ports, in a cold move: the target picks |
| vCPUs, memory, disk size, HTTP port, CPU limit, weight         | The memory, in a cold move: the imp arrives `stopped` and boots cold        |
| A warm move: the memory and the slot                           | A warm move: the source's broker CA (see below)                             |
| The disk, with everything in it (services too)                 | Open connections and sessions: they end                                     |
| Each checkpoint, its label and time (with a new ID) (2)        | Secret values: they never leave a host                                      |
| The egress policy                                              | Grants, when the target does not trust the source with `--grants`           |
| Grants, when the target trusts the source with `--grants` (1)  | Leases and holds: they stay behind, and go with the source's copy           |
| A template copy's owed identity reset                          | The audit logs and the event history                                        |
| The last 4 cold boots, so a client knows what ended its output | Public exposure: a public imp does not move                                 |

(1) With `--grants`, the target keeps each grant whose secret it holds by the same name, and logs
each grant it skips, as [Moves](#moves) says.

(2) A pin does not move: a pinned checkpoint stays kept on the source. To keep a moved checkpoint on
the target, pin it again there. A move refuses an imp with more than 4096 checkpoints.

A move sends no image, because the set carries the whole disk. A target without the image takes the
imp anyway, and the imp keeps the image's name and digest with no copy of the image on that host. A
[template](./templates.md) stays a template, with the name of the imp it came from.

### Leases

A move carries no [lease](./leases.md) and no hold. The source refuses to stop a running imp with a
live lease, and fails the move with `LEASED`. `impz move --stop` stops the imp first and ends its
leases from `leases.*`, as `impz stop` does: it passes `force`. A stopped or sleeping imp moves with
its leases left behind on the source, where they go with the source's copy. Take a new lease on the
target after the move.

### Warm moves

A sleeping imp moves with its memory, and wakes on the target where it left off: its processes, its
tmpfs and its page cache stay. The snapshot holds the host it was taken on, so the target must match
it. The target checks at the open and again against the memory it fetched, and a wake checks the CPU
as it does on any host ([moves](../architecture/storage/moves.md#saved-memory)). Otherwise the move
is refused, and the message names each fact that differs; `impz move --stop` moves the imp cold
instead.

| The target must have                                  | Why                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The same Firecracker, snapshot format and host kernel | A snapshot loads only on these.                                                                                                                                                                                                                                                                       |
| The same CPU model and CPUID flags                    | The guest kernel picked its code paths from them. In practice: the same kind of machine.                                                                                                                                                                                                              |
| The same `IMP_DATA_DIR` and storage backend           | The snapshot opens the disk and the system drive by path.                                                                                                                                                                                                                                             |
| The same `IMP_SUBNET`, and the imp's slot free        | The guest keeps its address, its gateway and its MAC.                                                                                                                                                                                                                                                 |
| The same `IMP_BROKER_PORT`                            | Running processes keep `HTTPS_PROXY`.                                                                                                                                                                                                                                                                 |
| The same `IMP_DNS`, for an `open` imp                 | An open imp asks those servers itself; a `public`, `box` or `none` imp asks the host's resolver.                                                                                                                                                                                                      |
| A source tap with the slot's MAC                      | The guest knows its gateway by that MAC. A tap made before taps took their slot's MAC has a random one: move such an imp with `--stop`. A host restart removes the taps while the guest keeps the MAC it knew: wake the imp once, which makes the tap with the slot's MAC, then sleep it and move it. |
| The imp on no private network                         | The guest holds its peers' addresses, which belong to other imps on the target: `impz net leave` first.                                                                                                                                                                                               |
| No IPv6 address in the imp                            | Its address is in the source's /64. `auto` makes a prefix per host; copy `<data>/net/ipv6-ula` to give two hosts the same one.                                                                                                                                                                        |

A warm move trusts the source with the target host, not only with the imp: the target's Firecracker
opens the paths that the source's snapshot names
([trust](../architecture/storage/moves.md#saved-memory)). Move warm only between hosts that trust
each other.

The target's broker CA goes into the guest at the first wake whose install succeeds. A process that
loaded the source's CA before the move fails TLS to the broker until it restarts. Open connections
end, as at any sleep.

### URLs

| URL                                        | After a move                                                                                                                              |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `http://<tailnet-host>:<20000 + slot>`     | Ends. The imp has a new host and slot: `impz url` on the target. A warm move keeps the slot, so the port stays and only the host changes. |
| `https://<label>.<domain>`                 | Ends. It follows the target's domain, when the target has one.                                                                            |
| `https://<prefix><label>.<tailnet>.ts.net` | Comes back: the target takes the per-imp name after the commit.                                                                           |

The source removes the per-imp name before it answers the target's accept, so the two hosts never
both serve it. A failed removal does not stop the commit. The target's pass then finds the service
still the source's and fails the name (`exists and this host does not own it`); the source's next
pass removes it and the target's next takes it, so the name comes back within two passes, at most 20
minutes ([per-imp names](./tailscale.md#what-impd-does)).

### Tickets

A ticket is the target's one-time secret for the one move. It names the imp, its project and its
byte count, and the one host that may use it. It travels in the `Imp-Move-Ticket` header, never the
URL, and each request that carries it is signed. The target must start reading the set within 30
minutes of the ticket, and the ticket expires 24 hours after it was issued.

### When a move fails

Before the target accepts, the imp stays on the source, though a `--stop` move may have stopped it.
The target removes what it fetched, and the source takes its mark off. A source that stopped a
running imp leaves it stopped. `impz move` says so; run it again. Run
`impz move <name> <host> --abort` to end a move under way: the source records the abort, and the
target drops its copy. Once the target has accepted, the move finishes: an abort answers that the
target committed the imp.

The move runs in the source and target impds, not in the CLI. An `impz move` stopped with Ctrl-C
leaves it to finish by itself: `impz ls --json` shows the mark until it does, and a second
`impz move` fails meanwhile.

An impd that restarts carries a move on from where it stopped. The source alone decides whether the
imp moved, so a restart on either host never leaves two runnable copies, or none
([moves design](../design/moves.md)).

### Limits

- Moves run over the tailnet only. impd refuses a peer URL that is not a literal tailnet address,
  and each host refuses a peer that the connected socket does not show on the tailnet. The tailnet
  ACL must let `tag:imp` reach `tag:imp` on the API port ([ACL](#the-acl)).
- The imp must be tailnet-only. The credential and DNS record of a
  [public imp](./https.md#public-imps) belong to the source's domain, so `impz move` refuses it: run
  `impz unexpose`, move it, then `impz expose` on the target. A marked imp refuses `impz expose` and
  `impz unexpose` with `MOVING`.
- Between two ZFS hosts the disk goes as a `zfs send` stream; any other pair sends the disk file
  ([ZFS](../architecture/storage/artifacts.md#artifact-sets)). Either way the checkpoints get new
  IDs on the target.
- A host holds one imp for each host label, and two hosts can each have a `dev`. A move refuses an
  imp whose label the target holds, and a per-imp tailnet name on the tailnet is one host's: the
  second fails with `exists and this host does not own it`.

### The ACL

Add the impd API port for imp hosts to reach each other:

```json
{ "action": "accept", "src": ["tag:imp"], "dst": ["tag:imp:7070"] }
```

Guests never reach it: their egress refuses `100.64.0.0/10`. impd reports its peer URL from its
tailnet IP and `IMP_API_PORT`; set `IMP_PEER_URL` when the source reaches it at another address
([configuration](./configuration.md#impd)).
