# Guest credentials

Grant a secret to an imp so that software in the guest can use an upstream service. The broker
identifies the imp from its network lease and looks up the grant by the requested hostname. When the
broker handles a request under a grant, it terminates the guest's TLS connection so it can check the
HTTP request and add the credential upstream. Impd keeps the secret value on the host and gives the
guest the proxy settings, certificate bundle and placeholders its tools use.

```mermaid
flowchart LR
    Guest -->|CONNECT| Listener[Broker listener]
    Lease[Open lease] -->|Identifies the imp| Listener
    Listener -->|Granted hostname on port 443| TLS[TLS terminator]
    TLS -->|HTTP request| Admission[Request admission]
    Grant[Current grant] --> Admission
    Secret[Host secret store] -->|Credential| Admission
    Admission -->|Admitted request and credential| Forwarder[Upstream forwarder]
    Forwarder --> Upstream[Upstream service]
    Listener -->|Other targets, if egress allows| Tunnel[Plain tunnel]
```

With a grant, one imp can use a particular generation of a named secret. The generation identifies
the secret's binding. The broker uses the binding to decide where and how to apply the secret. A
placeholder is a dummy value for a tool that expects a credential in its environment.

See [Guest networking](./guest-networking.md) for how the host assigns and protects lease addresses,
and [Authorization](../access/authorization.md) for who may manage secrets and grants.

## Secret bindings and grants

Impd keeps bindings and grants in the database and values in owner-only, unencrypted files on the
host. Impd writes a new value before publishing its database row so a request can use the value once
the row is visible. When you rotate a secret, impd keeps the generation and grants. To change the
binding, explicitly rebind the secret. Impd changes the generation and drops the old grants in the
same transaction. Keep grant lookups tied to name and generation so a grant cannot follow a name to
a different binding.

Impd checks hostname conflicts and rechecks supplied authority in the grant transaction, so an imp
cannot get two credentials for one hostname through concurrent grants. The secrets service applies
the filter to requests that use the selected credential. Keep the hostname conflict check even when
two filters cover different requests.

Require an explicit repository scope for GitHub App grants. A scope has one owner, the user or
organization that owns the repositories, and either bare repository names in that owner's account or
all of them. One App can be installed on many accounts, and a token covers one installation, so a
secret pins no installation and a scope covers one owner. Check that the host supports scopes before
sending a scoped grant because older hosts ignore the scope. When you copy a grant to a fork, keep
its filter, scope and pinned repository IDs.

## Guest trust and lease attribution

For an imp with grants, impd installs the bundle with the broker's certificate authority in the
current guest boot before supplying the broker environment to an exec. It also installs the bundle
at a start when the last certificate it put in the guest isn't this host's, so programs that arrive
in a move with memory trust the new host. A failed install leaves the imp running, and the next exec
tries again. An exec that requires the broker fails with `broker_not_ready` if it cannot start with
the full broker environment. When attaching with the same requirement, require a record that the
execution started with that environment because attaching cannot change a running process's
environment.

The broker listener accepts HTTP `CONNECT` from a source address that belongs to an open lease. It
closes connections it cannot attribute and rechecks the lease before relaying a tunnel. The broker
uses the lease to identify the whole imp, so the same grant covers requests from different processes
in that guest. Keep TLS terminators tied to the lease and hostname so reusing an address cannot
inherit the old imp's authority. The host waits for the broker to drain queued and open connections
before it reuses the address.

For a granted hostname on port 443, the listener uses a TLS terminator with a certificate for that
hostname. For other targets it can relay a plain tunnel under the imp's egress policy and the host's
address checks. With a grant, a guest can use a service through the broker even when direct egress
remains closed.

## Request admission and forwarding

Before admitting a request, match the normalized HTTP `Host` to the tunnel hostname and read the
current grant, even on reused connections. Return `421` if the header is missing or its hostname
differs from the tunnel hostname. Return `403` if the grant or the static or OAuth value file is
missing, or if OAuth state has no access token. Apply the filter's configured constraints to the
method and parsed path sent upstream. Refuse encoded separators in path filters because the upstream
might interpret them as segment breaks. The broker strips known method override headers on filtered
requests to preserve the method check.

Replace the configured credential header in the forwarder and use the binding's origin if set. You
can specify a separate HTTP or HTTPS origin in a static rule. Return HTTP redirects to the guest so
the broker sends the credential to the chosen origin alone. Strip guest copies of `Imp-Identity`,
including underscore spellings, to reserve the header for broker-signed tokens. When you request
identity in the rule and set `IMP_IDENTITY_ISSUER`, impd signs for the attributed imp and uses the
guest-facing hostname as the token's audience, even when the upstream origin differs. Verify the
token for its named audience and identify the imp by issuer and imp ID. Processes within the same
imp share that identity.

## Token renewal and revocation

The secrets service in impd owns secrets, grants and the tokens made from them. For each request,
the broker asks the service for a credential that is ready to send, and never reads a secret itself.
The broker forwards the stored access token for an OAuth secret.

On a `github-app` request, the service checks the filter before minting, and rechecks the grant,
including its scope, once it has the token. Before minting for an owner, the service looks up the
App's installation on that owner, first as a user and then as an organization, and checks that
GitHub's answer names the owner. It caches the installation ID by secret version and owner, and
looks it up again after a mint answers `404` or `401`. When no installation covers the owner, the
mint fails with a message that names the owner.

Cache installation tokens in memory by imp, secret version and scope, owner included. Set GitHub App
permissions in the secret's binding. Request tokens for the listed repositories, or for all
repositories if the grant allows access to all of them. Verify the permissions and any repository
list in GitHub's reply, by owner and name. When you first mint a token for the grant's scope, pin
each repository's ID by owner and name. Reject a later mint if a repository resolves to a different
ID. Drop the old scope's tokens and pins when the scope changes. A grant's HTTP filter leaves the
token's repository scope intact. If minting fails and no usable token is available, return `502`
with a `mint-failed` refusal.

After an HTTP `401`, impd can refresh an OAuth token or discard and replace a rejected installation
token. Resend only bodyless requests because the first send can consume the body. Before resending
with a renewed credential, check that the current grant authorizes the request with both the
original and renewed credentials. Renewal can outlast the grant that admitted the request.

A filter change applies from the next request. Apply the same admission checks to a WebSocket
handshake and require `GET` because that is what the broker sends upstream. After the upgrade, the
broker relays messages without applying the HTTP filter to frames. When a lease retires or the
hostname loses its grant, the broker retires the terminator, closes tracked WebSockets and blocks
pending guest upgrades. After grant revocation, an admitted HTTP request can finish. A guest that
sends more than an upstream reads meets the same
[WebSocket limits](./guest-networking.md#wake-proxy) as a client of the wake proxy.

## Broker audit

The broker attributes audit rows to the imp from the lease. It records paths without queries and
omits guest headers and bodies. The broker can omit a row for a connection it cannot attribute. Impd
limits refusal writes by lease so cheap refusals cannot trigger unbounded database writes.
