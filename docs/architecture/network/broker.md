# The credential broker

A coding agent in an imp needs API tokens, and a token the guest holds can be read and sent anywhere
by whatever runs there. The broker keeps the tokens on the host instead. The owner grants a secret
to an imp, and the broker adds it to the imp's requests to that secret's hosts, so the guest, its
disk, its snapshots, its checkpoints and its forks hold only a placeholder. For secrets, grants and
their kinds, see the [connectors guide](../../guides/connectors.md).

## The path of a request

```mermaid
flowchart LR
  G["a tool in the guest"] -->|"CONNECT, through HTTPS_PROXY"| F["broker front port<br>on the imp's gateway"]
  F -->|"granted host"| TT["TLS terminator<br>for the lease and host"]
  F -->|"any other host"| P["plain tunnel to a<br>checked public address"]
  TT -->|"credential added"| U["the service"]
  P --> U
```

Each guest reaches the broker's front port on its own gateway. Besides the resolver's port and any
port in `IMP_HOST_TCP_PORTS` (empty by default), the front port is the only port of the host
container that a guest may reach ([networking](./networking.md#the-base-firewall)). The broker takes
only `CONNECT`.

The broker identifies the imp by the source address of the connection. That address belongs to one
slot, the block of addresses that impd gives an imp for its life, and the slot's `open`
[lease](./networking.md#slot-leases) records which imp holds it. Each imp has its own tap, the
host's end of its network link. A strict reverse-path check on the taps drops a packet whose source
address is not the sending imp's, so a guest cannot send with another guest's address. The broker
closes a connection from an address with no `open` lease, whether or not guests run in
[network namespaces](./networking.md#a-guests-namespace).

The broker reads the lease again after the `CONNECT` head and after it resolves a tunnel's target,
on every path, so a lease that retired in the meantime gets no tunnel, no refusal record and no
terminator (the TLS server that adds a credential). It keys its connection limit, open tunnels,
refusal budget and terminators by the lease. A slot's next lease starts with none of the previous
lease's state, because each broker drain, one of the cleanup steps that
[release a lease](./networking.md#slot-leases), prunes that state.

A connection to a host the imp has a grant for goes into a TLS terminator for that lease and host, a
Bun server on a unix socket in the data directory, with a leaf certificate from the broker's own CA.
The guest trusts that CA, because impd writes it into the guest's trust bundle. The terminator reads
the grant, the rule and the value for each request as it arrives, not when the connection opens, so
a revoke takes effect on the next request. A periodic task in impd stops each terminator that no
grant covers, and renews the leaf certificates of the rest.

The terminator writes an audit row for each request it sent with a credential. A grant may carry a
method and path filter, read with the grant, and the terminator refuses a request outside it before
the credential goes into any header ([narrow a grant](../../guides/connectors.md#narrow-a-grant)).
The front port and the terminator also record each request they refuse, with the imp, the reason and
the host when the request names one. Both refuse before they add any credential, so a refused row
never holds one.

A WebSocket upgrade takes the same checks as a request. The terminator then opens its own WebSocket
to the service with the credential, and relays each message between the guest's connection and its
own. The terminator tracks each open WebSocket by lease and host, and the periodic task that stops a
terminator closes them as well, so a revoke ends an open WebSocket as it ends the next request.

Any other host gets a plain tunnel. A tunnel starts inside the host container, past the firewall
that holds the guests in, so the broker refuses a tunnel to every private, shared, loopback and
link-local range, the imp range, the blocked IPv6 ranges and the container's own addresses. It also
limits tunnels to what the imp's egress policy allows ([egress](./egress.md)). The broker takes
these ranges from the code that builds the egress firewall's rules, so a range the firewall refuses
an imp is refused to its tunnels as well. A host a grant covers stays reachable under every policy,
because the terminator dials it from the host container.

## Secrets

The values live in the data directory, one file each, readable by root only. The database holds each
secret's name, hosts and grants with their filters, and never a value.

A backup and a move carry no value. A restore or a move brings back each grant, with its filter,
only on a host that has a secret of the same name. impd sends a filtered grant separately from the
others, so an impd that predates filters drops it instead of granting the whole host. It sends a
grant with a scope in a third list, with the client ID, installation ID and permission set of its
secret, so an impd that predates scopes drops it too. The target skips a scoped grant, and reports
it, when its secret of that name differs in any of the three, because a bare repo name means another
repo in another installation. A scoped grant brings the repo IDs it has pinned, so a restored grant
still refuses a repo whose name went to another repo. The target also skips a scoped grant whose
scope holds a key or a kind it doesn't know, because that key could narrow the scope. A grant of a
GitHub App secret from before scopes comes back for every repo, with no check of the secret. From
9.0.0, the header and the manifest mark their grants as scoped, and the target skips a grant without
a scope when its secret of that name is a GitHub App secret.

An OAuth secret holds a refresh token. impd exchanges it on the host for an access token before the
current one expires, so the guest holds only the placeholder.

A GitHub App secret holds the App's private key and a permission set instead of a refresh token.
When a request needs a token, the terminator asks the installation token cache, which signs a
short-lived JSON Web Token (JWT) with the key and trades it with GitHub for an installation token
with the secret's permissions, for the grant's list of repos, or for every repo when the grant's
scope is `all`. The cache keeps one token for each imp, secret generation and scope in memory only,
mints a new one shortly before the old one expires, shares one mint between requests that arrive
together, and briefly remembers a failed mint. impd never writes an installation token to disk: the
secret's value file holds the key and the outcome of the last mint. The terminator checks the
grant's path filter before it asks for a token, and reads the grant again after a mint, so the
broker sends no request when the grant's secret, scope or filter changed during the mint. impd
compares GitHub's answer with the secret's permissions and the grant's repos, and pins each repo's
GitHub ID from the first mint of a scope, so a renamed repo whose old name went to another repo
fails the mint. impd keeps the IDs in the grant's row, and drops them when the grant gets a new
scope or is removed.

A secret may also set an upstream for a host with no public name, such as a service on the owner's
machine. The guest then uses a made-up host name, and only the broker resolves it.

An imp holds one credential per host, so impd refuses a grant that covers a host another of the
imp's grants covers. It checks for the clash and writes the grant in one transaction. A fork copies
its source's grants with their filters and scopes, as far as the forking caller could make them
itself ([auth](../control/auth.md#scopes)).

## Imp identity tokens

When a secret has `--identity`, the terminator adds a token that impd signs, and it removes the
guest's own `Imp-Identity` header on every request, so the guest cannot claim another imp's identity
([imp identity](./identity.md)).

## Who gets the proxy

An exec in an imp with a grant gets the proxy and CA variables (`HTTPS_PROXY`, `SSL_CERT_FILE` and
the other variables in [how the broker works](../../guides/connectors.md#how-it-works)) once impd
has written the CA bundle into the guest, which it does before the first exec of each boot or wake.
An exec that [requires the broker](../../guides/connectors.md#requiring-the-broker) fails instead of
starting without it. Services started from the image's service files get none of it. A tool that
ignores `HTTPS_PROXY`, or keeps a trust store of its own, goes around the broker and gets no
credential.
