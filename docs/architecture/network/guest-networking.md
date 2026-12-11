# Guest networking

impd holds a slot lease for an imp so the host can keep its network placement across sleep and wake.
In a network namespace, the guest keeps its own network settings while the host routes by the slot's
outside addresses. The resolver uses the lease to identify the guest, and the host firewall uses the
placement to enforce the imp's egress policy. The wake proxy routes to the imp by identity and waits
for it to run before using its current outside address.

```mermaid
flowchart LR
    Guest["Guest"] <-->|Inside address| Namespace["Network namespace"]
    Namespace <-->|Outside address| Host["Host routing"]
    Lease["Slot lease"] -->|Owns the placement| Host
    Host --> Resolver["Resolver"]
    Host --> Firewall["Host firewall"]
    Firewall --> Destination["Uplink or private network peer"]
    Client["HTTP or WebSocket client"] --> Proxy["Wake proxy"]
    Proxy -->|Resolve identity and wait for wake| Runtime["Imp runtime"]
    Proxy -->|Dial current outside address| Host
```

A slot is a numbered place in the host's address plan. A slot lease records which imp holds that
place, its outside addresses, and how its network device attaches to the host. The inside link is
the address, gateway and link-layer settings that the guest carries in memory.

Read [guest lifecycle](../guests/lifecycle.md) for how impd restores a VM and
[guest boot](../guests/boot.md) for how an imp takes on its identity.
[Guest credentials](guest-credentials.md) covers how the broker uses the lease to apply a grant to
an outbound request.

## Inside link and outside addresses

On a cold boot in a namespace, impd sets the guest's fixed inside IPv4 settings and MAC. When IPv6
is enabled, it gives the guest a fixed inside IPv6 link too. The namespace translates between that
link and the slot's outside addresses, which the host routes through the virtual Ethernet pair that
joins the namespace to the host. Preserve the inside link on a memory restore so the guest can keep
its interface and routes. An outside address change still breaks connections that used the old
address.

With `IMP_GUEST_NETNS=false`, the guest attaches directly to a host tap and its link carries the
slot's address. When an imp with a host tap wakes into a namespace, impd can keep the lease and
translate the link that the guest already has. The imp record retains that link even after a lease
goes away. Keep the link that memory holds until a cold boot can set a different one. impd refuses
to start with namespaces disabled while stored leases still name namespaces.

Check the guest's source before translating it. The namespace drops IPv4 packets whose source
differs from the guest's inside address. The host checks return routes, and the resolver and broker
match source addresses to open leases. Keep the gateway's resolver, broker and configured host
listener ports subject to the host's input rules. Those local services and forwarded traffic pass
through different rules.

## Lease ownership and reuse

impd stores the lease in SQLite and rebuilds its lookup of open leases from the rows on restart. A
slot can belong to one imp at a time, and a sleeping imp can keep its lease open. When impd restores
a boot template or restores a memory fork for the first time, it uses a `claiming` lease to block IP
traffic from the guest while the guest agent takes on the imp's identity over vsock. If opening the
lease fails, the runtime tries to stop the guest. On restart, impd rebuilds namespace rules from the
rows of the leases it restores, so an open ruleset alone cannot prove that the lease opened. A host
tap cannot close traffic for a claim.

When impd releases a lease, it removes it from open lookups, records it as `retiring` and removes
the link before draining work for that placement. impd clears the slot's address sets and tracked
flows that originated at the lease's addresses. The resolver drains queued queries and waits for
queries in flight, the broker drains queued accepts and closes connections, and the wake proxy stops
the slot listener and its connections. Keep the slot reserved when a drain fails or times out. A
retry waits for a drain still in flight, so it cannot free the address while an earlier attempt
still works on it.

## Egress and DNS

impd builds the host firewall from stored egress policies and private network membership. `open`
permits broad outbound access within the host firewall's limits. `public` checks the destination and
requires a default-route interface. For new connections, `box` permits listed ranges and addresses
learned from allowed DNS answers, and requires an explicit range for destinations blocked by its
private address rules. `none` denies ordinary forwarding. impd refuses to start an imp when it
detects that it cannot enforce its restrictive policy. If the firewall update or policy check fails,
impd restores the previous policy in the database and tries to rebuild the firewall. After the
update and check succeed, impd updates which broker tunnels may stay open and tries to flush the
imp's outbound IPv4 flows for restrictive modes. The tunnels need their own cleanup because they use
host sockets.

The egress firewall permits IPv4 traffic between private network members ahead of per-imp policy.
The base firewall must accept the packets that the egress firewall marks as peer traffic. The
resolver answers private names from shared membership before checking external DNS policy, so peer
names work even under `none`. A qualified name under a known private network gets `NXDOMAIN` when
the guest has no matching peer, which keeps that lookup local. Keep name visibility and forwarding
tied to the same membership. When the last shared network between two peers goes away, impd removes
their forwarding permission and attempts to flush their tracked flows. A peer with broader egress
can relay for another member, so joining a private network can change what the user's imp can reach.

For restricted modes, the firewall redirects IPv4 TCP and UDP port 53 traffic bound for addresses
outside the slot address pool to the resolver. For an `open` imp on a private network, the firewall
redirects port 53 queries aimed at configured IPv4 DNS servers. The resolver checks the source's
open lease again after upstream work so a late answer cannot grant access to the next occupant.
Under `box`, the resolver waits for any firewall update it queues for the allowed name's answer
chain before replying. impd tracks when each address's permission expires. Under `public`, the
resolver screens blocked addresses from the reply and the firewall still checks the connection. A
name served by a broker grant can resolve without adding a direct connection permission.

## Wake proxy

The host can take HTTP requests and WebSocket upgrades while the guest sleeps. Resolve the target
imp before waking it and dial the address returned by the runtime after wake. A slot listener checks
its original owner's ID and a Tailnet service socket checks the imp ID and socket path, so an old
listener cannot route a request to the next holder of a slot or name.

The public HTTPS listener checks the imp's exposure, any required credential and its request limits
before asking the runtime to wake it. Public DNS points at the proxy, so the listener checks the
exposure even for a name that still resolves after the user takes the imp private. Keep the imp ID
that passed admission through the wake, since a different imp can take the same host label. For
automatic sleep, the proxy counts streaming responses and open WebSockets as activity. If the
runtime cannot wake the imp, the proxy reports a wake failure. If the guest runs but its HTTP server
cannot be reached, the proxy reports an upstream failure.
