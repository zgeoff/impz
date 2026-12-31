# Guest networking

An imp can keep its place on the host network across sleep and wake because impd holds its slot
lease. In a network namespace, the guest keeps its own network settings while the host routes by the
slot's outside addresses. The resolver uses the lease to identify the guest, and the host firewall
uses the placement to enforce the imp's egress policy. The wake proxy identifies the target imp and
waits for it to run before dialing its current outside address.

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

A slot is a numbered place in the host's address plan. In the slot lease, you can find which imp
holds the slot, its outside addresses and how its network device attaches to the host. The inside
link is the address, gateway and link-layer settings that the guest carries in memory.

Read [guest lifecycle](../guests/lifecycle.md) for how impd restores a VM and
[guest boot](../guests/boot.md) for how an imp takes on its identity. Read
[guest credentials](guest-credentials.md) for how the broker uses the lease to apply a grant to an
outbound request.

## Inside link and outside addresses

On a cold boot in a namespace, impd sets the guest's fixed inside IPv4 settings and MAC. When IPv6
is enabled, impd also sets a fixed inside IPv6 link. The namespace translates between the inside
link and the slot's outside addresses. The host routes those addresses through the virtual Ethernet
pair between the host and the namespace. Preserve the inside link on a memory restore so the guest
can keep its interface and routes. An outside address change still breaks connections that used the
old address.

With `IMP_GUEST_NETNS=false`, the guest attaches directly to a host tap and its link carries the
slot's address. When an imp with a host tap wakes into a namespace, impd can keep the lease and
translate the link the guest used with the host tap. The link stays in the imp record after the
lease ends. Keep the link that memory holds until a cold boot can set a different one. impd refuses
to start with namespaces disabled while stored leases still name namespaces.

Check the guest's source address before translating it. The guest must use its assigned inside
addresses. For IPv6 local discovery and multicast listener reports, the guest can use unspecified or
link-local addresses. The namespace drops router advertisements and redirects. The host checks
forwarded traffic against the slot's outside source addresses and checks return routes. Preserve the
address checks when changing lease attribution because the resolver and broker match source
addresses to open leases. Keep the gateway's resolver, broker and configured host listener ports
subject to the host's input rules because the host uses separate rules for local services and
forwarded traffic.

## Lease ownership and reuse

impd stores the lease in SQLite and rebuilds its lookup of open leases from the rows on restart. A
slot can belong to one imp at a time, and a sleeping imp can keep its lease open. To restore a boot
template or a memory fork on its first wake, you need a network namespace. In the namespace, impd
uses a `claiming` lease to block guest IP traffic while the guest agent takes on the imp's identity
over vsock. If opening the lease fails, the runtime tries to stop the guest. On restart, impd
rebuilds namespace rules from the rows of the leases it restores. To confirm that a lease opened,
you need more evidence than an open ruleset.

When impd releases a lease, it removes it from open lookups, records it as `retiring` and removes
the link before draining work for that placement. impd clears the slot's address sets and tracked
flows that originated at the lease's addresses. The resolver drains queued queries and waits for
queries in flight, the broker drains queued accepts and closes connections, and the wake proxy ends
every connection to the slot. Keep the slot reserved when a drain fails or times out. On retry, wait
for any drain from an earlier attempt to finish before freeing the address.

## Egress and DNS

impd builds the host firewall from stored egress policies and private network membership. `open`
permits broad outbound access within the host firewall's limits. `public` checks the destination and
requires a default-route interface. For new connections, `box` permits listed ranges and addresses
learned from allowed DNS answers, and requires an explicit range for destinations blocked by its
private address rules. `none` denies ordinary forwarding. impd refuses to start an imp when it
detects that it cannot enforce its restrictive policy. If the firewall update or policy check fails,
impd restores the previous policy in the database and tries to rebuild the firewall. After the
update and check succeed, impd updates which broker tunnels may stay open and tries to flush the
imp's outbound IPv4 and IPv6 flows for restrictive modes. In the transaction that writes the policy,
impd also stores which flows to end. Clean up broker tunnels separately because they use host
sockets.

The egress firewall permits IPv4 traffic between private network members before applying per-imp
policy. Accept packets marked as peer traffic by the egress firewall in the base firewall. The
resolver answers private names from shared membership before checking external DNS policy, so peer
names work even under `none`. If the guest has no matching peer for a qualified name under a known
private network, the resolver returns `NXDOMAIN` to keep the lookup local. Keep name visibility and
forwarding tied to the same membership. When two peers stop sharing their last network, impd removes
their forwarding permission and attempts to flush their tracked flows. A peer with broader egress
can relay for another member, so joining a private network can change what the user's imp can reach.

For restricted modes, the firewall redirects IPv4 TCP and UDP port 53 traffic bound for addresses
outside the slot address pool to the resolver. For an `open` imp on a private network, the firewall
redirects port 53 queries aimed at configured IPv4 DNS servers. The resolver checks the source's
open lease again after upstream work so a late answer cannot grant access to the next occupant.
Under `box`, the resolver waits for any firewall update it queues for the allowed name's answer
chain before replying. impd tracks when each address's permission expires. Under `public`, the
resolver screens blocked addresses from the reply and the firewall still checks the connection. A
name served by a broker grant can resolve without granting permission to connect directly.

## Wake proxy

The host can take HTTP requests and WebSocket upgrades while the guest sleeps. Resolve the target
imp before waking it. After wake, dial the address the runtime returns. Have the slot listener check
its original owner's ID and the Tailnet service socket check the imp ID and socket path. These
checks keep an old listener from routing a request to the next holder of a slot or name.

An address can lead to one service of an imp instead of the imp's HTTP port. impd stores the
service's port in the imp's row, not in the guest, so the proxy can route while the guest sleeps and
a guest cannot claim an address. impd checks each address against every imp and service in the
transaction that writes it. It matches a request to a whole address because a name can contain `--`.
The public listener serves only an imp's own address.

The public HTTPS listener checks the imp's exposure, any required credential and its request limits
before asking the runtime to wake it. Public DNS points at the proxy, so the listener checks the
exposure even for a name that still resolves after the user takes the imp private. Keep the admitted
imp's ID through the wake because a different imp can take the same host label. For automatic sleep,
the proxy counts streaming responses and open WebSockets as activity. If the runtime cannot wake the
imp, the proxy reports a wake failure. If the guest runs but its HTTP server cannot be reached, the
proxy reports an upstream failure.

The proxy queues what a WebSocket client sends until the guest reads it, and limits that queue so
one slow app can't fill impd's memory. A client that sends more once the queue is full is closed
with code `1013`, and the guest loses what it had not read. After a client leaves, the guest gets a
short time to read the rest.
