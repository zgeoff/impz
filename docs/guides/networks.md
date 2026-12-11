# Private networks

By default no imp can reach another. A network lets a set of imps reach one another: a web imp and
its database, or a build imp and a cache. An imp can be on more than one network, and each network
is separate: two imps reach each other only when they share one.

```sh
impz net create lab                # an empty network
impz new web --net lab             # on lab from its first boot
impz net join lab db               # an existing imp, at once, whatever its state
impz exec web -- ping db           # by its imp name
impz exec web -- ping db.lab.internal
impz net ls                        # NAME  IMPS
impz net leave lab db              # its connections to web end
impz net rm lab                    # members that share no other network lose their connections
```

`--net` takes a comma-separated list, and each network must exist. Joining twice and leaving a
network the imp is not on do nothing.

## What a network allows

- Every member reaches every other member on any port, over TCP, UDP and ICMP, whatever either one's
  [egress policy](../architecture/network/guest-networking.md#egress-and-dns) is. The firewall still
  holds a `public`, `box` or `none` imp to its policy for every address outside the network.
- A non-member imp reaches no member, and no member reaches it. A packet between two imps that share
  no network is refused: TCP gets a reset, the rest ICMP admin-prohibited.
- A network carries IPv4 only. Two members do not reach each other over IPv6, and impd answers only
  A records for their names.
- A leave, a `net rm` and an `impz rm` take effect at once. A held connection between two imps that
  no longer share a network gets a reset on its next packet, and impd deletes the pair's conntrack
  entries. A pair that still shares another network keeps its connections.
- A sleeping imp does not wake for a packet from a peer. Hold it (`impz hold`), or wake it first.
- A fork joins no network: a join is a choice made for each imp. A
  [backup](../architecture/storage/backups.md) keeps each imp's network names, and a restore puts
  the imp back on them and recreates any network that is gone.

## A network is a trust boundary

A network weakens the egress policy of a member whenever an imp that reaches more is on it too. An
`open` peer reaches anything outside the network, so it can relay for the others: a proxy, a port
forward or a tunnel on it carries a box imp's traffic anywhere. A `public` peer does the same to the
internet for a `box` or `none` member. A `public`, `box` or `none` imp on a network trusts every
open peer on it with its egress, and a `box` or `none` imp trusts every public peer.

`impz net join` warns when a join puts a `public`, `box` or `none` imp on a network with an `open`
one, or a `box` or `none` imp with a `public` one, from either side, and `--json` carries the same
text in `warning`. `impz new --net` and `impz policy` print the same warning on stderr, one for each
of the imp's networks that mixes them; the API returns them in `networks.warnings`. To keep a box
imp boxed, keep every imp on its networks `box` or `none`.

## Names

impd answers for the members' names. A guest asks through its usual resolver, `IMP_DNS`: a member's
queries go to impd, which answers these names itself and never sends them upstream. An `open` imp on
no network asks `IMP_DNS` directly and gets its NXDOMAIN from there.

| Name                                   | Answer                                                               |
| -------------------------------------- | -------------------------------------------------------------------- |
| `<label>.<network>.internal`           | the imp's address, for an imp on that network with the asker         |
| `<label>`                              | the same, for a bare label of an imp the asker shares a network with |
| the reverse name of a member's address | `<label>.<network>.internal`, once for each network the two share    |

- Any other name under `<network>.internal` for a network that exists, or under the reverse zone of
  `IMP_SUBNET`, is NXDOMAIN, the same answer whether the name does not exist or names an imp the
  asker shares no network with. A guest cannot use these answers to list imps, though it can tell
  which network names exist.
- Every other `.internal` name, such as `metadata.google.internal` or a company's own, is resolved
  as it would be without a network.
- A bare name that is a peer's host label gets the peer's address, even when `IMP_DNS` has an answer
  for it. An imp's label is its name, or `<name>--<project>` for an imp in a project, and impd
  refuses an imp whose label another imp holds, so two peers never tie. A bare name that is no peer
  is resolved as it would be without a network.
- When the guest shares more than one network with a peer, a reverse lookup answers one name for
  each, sorted by network name.
- The answers have a TTL of 5 s, so a join or a leave shows soon in a guest's cache.
- An imp's own name answers too: `web.lab.internal` from `web` is its own address.
- A member can run a DNS server for its peers: a query to another imp's address on port 53 goes to
  that imp, not to impd.
- An `open` imp on a network sends every query to `IMP_DNS` through impd, so its DNS now depends on
  impd: it stops while impd restarts, and it has a rate limit, higher than a box imp's (a burst of
  2000, then 1000 a second). Off every network, an open imp asks `IMP_DNS` directly again.

## Access

Creating and deleting a network are host-wide calls, so a [token](./tokens.md) limited to some imps
can do neither. It cannot pass `--net` to `impz new` either: a member reaches every other member, so
a `dev-*` token could reach past its imps. It can join and leave its own imps, and list networks,
and sees only its own imps in them. `impz net ls` needs `read`; `impz net join` and `impz net leave`
need `manage` on the imp; `impz net create` and `impz net rm` need `manage` with no imp patterns.

## How it works

For the firewall rules and the resolver's part, see the
[networking page](../architecture/network/guest-networking.md#egress-and-dns).
