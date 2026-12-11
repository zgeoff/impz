# Guest credentials

The user grants a secret to an imp so that software in the guest can use an upstream service. The
broker identifies the imp from its network lease and looks up the grant by the requested hostname.
On the granted path, the broker terminates the guest's TLS connection so it can check the HTTP
request and add the credential upstream. Impd keeps the secret value on the host and gives the guest
the proxy settings, certificate bundle and placeholders its tools use.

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

A grant lets one imp use a particular generation of a named secret. The generation identifies the
secret's binding, which sets where and how the broker applies it. A placeholder is a dummy value for
a tool that expects a credential in its environment.

See [Guest networking](./guest-networking.md) for how the host assigns and protects lease addresses,
and [Authorization](../access/authorization.md) for who may manage secrets and grants.

## Secret bindings and grants

Impd keeps bindings and grants in the database and values in owner-only, unencrypted files on the
host. It writes a new value before publishing its database row so the broker can read the value once
the row is visible. Rotation keeps the generation and grants. Changing the binding requires an
explicit rebind, which changes the generation and drops old grants in the same transaction. Keep
grant lookups tied to name and generation so a grant cannot follow a name to a different binding.

Impd checks hostname conflicts and rechecks supplied authority in the grant transaction, so
concurrent grants cannot give an imp two credentials for one hostname. A filter limits use of the
selected credential. Keep the hostname conflict check even when two filters cover different
requests.

## Guest trust and lease attribution

For an imp with grants, impd installs a bundle that includes the broker's certificate authority
before it supplies the broker environment to an exec. Keep successful installation tied to the guest
boot. An exec that requires the broker fails with `broker_not_ready` if the launch cannot use that
environment intact. An attach with that requirement needs a record that the execution started with
it, because an attach cannot change a running process's environment.

The broker listener accepts HTTP `CONNECT` from a source address that belongs to an open lease. It
closes connections it cannot attribute and rechecks the lease before relaying a tunnel. The lease
identifies the whole imp, so the same grant covers requests from different processes in that guest.
Keep TLS terminators tied to the lease and hostname so reusing an address cannot inherit the old
imp's authority. The host waits for the broker to drain queued and open connections before it reuses
the address.

For a granted hostname on port 443, the listener uses a TLS terminator with a certificate for that
hostname. For other targets it can relay a plain tunnel under the imp's egress policy and the host's
address checks. A grant can let a guest use a service through the broker while direct egress remains
closed.

## Request admission and forwarding

Before admitting a request, match the normalized HTTP `Host` to the tunnel hostname and read the
current grant, even on reused connections. A missing `Host` or mismatched hostname yields `421`. A
missing grant, a missing static or OAuth value file, or OAuth state without an access token yields
`403`. Apply the filter's configured constraints to the method and parsed path sent upstream. Path
filters refuse encoded separators that the upstream might interpret as segment breaks. The broker
strips known method override headers on filtered requests to preserve the method check.

The forwarder replaces the configured credential header and honors the binding's origin if set. A
static rule can name a separate HTTP or HTTPS origin. Return HTTP redirects to the guest so the
broker sends the credential to the chosen origin alone. Strip guest copies of `Imp-Identity`,
including underscore spellings, to reserve the header for broker-signed tokens. When the rule
requests identity and `IMP_IDENTITY_ISSUER` is set, impd signs for the attributed imp and uses the
guest-facing hostname as the token's audience, even when the upstream origin differs.

## Token renewal and revocation

The broker forwards the stored access token for an OAuth secret. On a `github-app` request, the
broker checks the filter before minting and rechecks the grant before using the token. The broker
caches installation tokens in memory by imp and secret version. GitHub App permissions belong to the
secret's binding, and the broker requests tokens for the entire installation. A grant's HTTP filter
limits broker requests and leaves the token's repository scope intact. A failed mint with no usable
token yields `502` and a `mint-failed` refusal.

After an HTTP `401`, impd can refresh an OAuth token or discard and replace a rejected installation
token. Allow a resend only for a request without a body, with a renewed credential and after
rechecking the grants used for both credentials. The first send may have consumed the body, and
renewal can outlast the grant that admitted the request.

Filter changes apply on the next request. Apply the same admission checks to a WebSocket handshake
and require `GET` because that is what the broker sends upstream. After the upgrade, the broker
relays messages without applying the HTTP filter to frames. When a lease retires or the hostname
loses its grant, the broker retires the terminator, closes tracked WebSockets and blocks pending
guest upgrades. After grant revocation, an admitted HTTP request can finish.

## Broker audit

The broker attributes audit rows to the imp from the lease. It records paths without queries and
omits guest headers and bodies. Unattributed connections can leave no row, and impd limits refusal
writes by lease so cheap refusals cannot drive unbounded database writes.
