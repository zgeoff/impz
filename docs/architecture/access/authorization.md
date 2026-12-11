# Authorization

impd identifies the caller before it decides what that caller can do on the host or on an imp. The
decision pairs the scope of the operation with the resources that the caller's grants reach. A
control API write can pass admission and still fail when impd checks the credential at the lock or
write boundary. For an open connection, impd uses the checks and revocation signals of that
protocol.

A principal is the caller impd derives from a credential. It carries a stable identity where one
exists, the grants used to decide access, and the credential IDs and expiry that can end that
access. An access grant pairs a scope with the resources it reaches.

## Caller identity

On the control listener, impd tries bearer authentication before a dashboard session or a tailnet
peer. It refuses a recognized bearer header with an invalid token, so a bad explicit credential
cannot gain the authority of an ambient one. impd keeps the host's root token outside the token
table and gives it `manage` on `all`. For a token it issues through the API, impd stores a hash and
returns the secret at creation.

A dashboard cookie proves a token ID until the cookie expires. impd resolves that ID to the token's
current grants and accepts the cookie only on routes that enable it and pass the same-origin check.
A page served by an imp on another port can be same-site with the dashboard, so a same-site check
alone would give the page access to the dashboard's credential.

For tailnet access, impd requires a known host and checks any supplied origin against the request
host and port. The browser's site metadata must indicate same-origin or direct navigation when that
metadata is present. It uses the connected peer address or redeems a one-use handle from its own
proxy over loopback, so a caller cannot supply its own peer address in a forwarded header. impd
excludes the host's own tailnet addresses and applies the first configured rule that matches the
peer resolved by Tailscale. Keep ownership tied to a stable identity. A tagged node needs a stable
node ID to hold a lease or own an imp, because a later node can take its name.

A token-bound SSH key acts as the token's principal, with the key's binding as an additional
credential that can be revoked. The gateway tries the binding before the host's `authorized_keys`,
which grants unrestricted imp access. impd refuses to unbind a key while the file lists it, since
the next login could otherwise gain access through the file.

Public `/mcp` verifies its own OAuth or service bearer. An OAuth grant carries the scope and imp
limits the user approved. Check a legacy grant against its approving token's compatibility summary.
A service credential needs a configured client to supply its imp limits. Keep the MCP session tied
to its credential and pass the current request's principal through to RPC. Tool discovery uses
scope, and RPC still checks the target of the tool call.

In production, require a tailnet connection for host-to-host moves and authenticate the request's
issuer with a trusted signing key. The ticket names the peer issuer allowed to act on it. Check the
peer issuer alongside any phase and deadline checks, including on calls that can settle the move
after expiry.

## Scope and reach

Declare access on the RPC contract. impd refuses a caller procedure without a rule. Scope ranks
`read`, `exec`, then `manage`, with each higher scope including the lower ones. Keep scope and reach
on the same grant. A caller with `manage` on one project and `read` on another cannot combine the
two to manage both. For a host target, require a grant on `all` at the scope the contract specifies.

Match the imp's stored attributes. A selector combines its project, owner, label, and name
conditions. A name selector with no projects reaches only imps outside a project. This preserves the
reach of older tokens and other callers that supply scope and name patterns as a single grant. For
tokens with explicit grants, keep the compatibility summary out of RPC target checks. The highest
scope and the combined name patterns can describe authority that no single grant gives.

Check the imp the call would leave behind as well as the imp it names. For a placement change, one
grant must cover the imp both before and after the change. For a fork, check the source and
destination separately, using the source's project and labels where the caller leaves them out.
Require a grant on `all` for an unnamed create because impd chooses the name.

Check the other resources that creating an imp would expose. A create request that specifies
networks needs `manage` on `all` because the imp can reach others on those networks. To create from
a template with a recorded source name, require `manage` on the imp that matches its source, or
host-wide authority if impd finds no match. Use the same resolved image for this check and for
creation, so moving an alias cannot swap in another template.

Keep the limited image exception tied to both the image name and the registry reference. A scoped
token with an image reference prefix can add an image by reference when its grants reach the image
name and the reference matches the prefix. Require a digest on that path so retagging cannot change
what impd pulls. Publishing a template from an imp requires host-wide authority.

Apply reach to what the caller can see as well as what they can change. RPC returns `NOT_FOUND` for
a named imp the read check hides and can return `FORBIDDEN` when the caller can see the imp but
lacks the authority for the operation. Filter lists and event payloads by imp identity and
attributes, so two imps with the same name cannot share visibility by accident. Event rows that impd
cannot associate with an imp are visible only to host managers. Lease ownership follows the
principal's identity across credentials that prove it, and a user who can read an imp sees only
their own lease details unless they have host-wide `manage`.

## Authority at the write

Carry the resolved imp ID and the placement used for admission across waits. The ID prevents a
reused name from redirecting the operation. Where the service compares placement under the imp lock,
a changed project or labels yields `CONFLICT` before the caller's action. Run the write guard after
the lock or storage wait it covers, so callers whose credentials were removed or expired while
queued cannot act on the earlier decision.

The write guard checks the current time and any rows that back the credential. It refuses a missing
backing row with `UNAUTHORIZED` and an expired credential with `FORBIDDEN`. If a token, dashboard
session, or bound key draws grants from a token row, impd returns the current grants, secret
delegation list, and image reference prefix. Keep the check in the transaction when the write
depends on those rows. Where the operation decides again, use the returned authority. For example,
imp creation checks the destination alongside insertion, and token creation checks that a single
current grant covers each grant the caller wants to issue.

For secret delegation, a scoped manager needs authority over the imp and a delegation entry for the
secret's current generation. The generation changes when the secret is rebound, so the old entry
cannot authorize the new binding. Recheck both in the grant transaction. OAuth and service callers
cannot grant or revoke secrets, and callers with a secret delegation list cannot fork or move an
imp.

## Open connections

An exec ticket proves the right to open a connection for one imp ID. The browser can present this
short-lived, single-use ticket without putting its bearer token in the URL. Redemption checks
revocation, reloads token-backed grants where applicable, and checks current exec access to the imp.
An exec socket checks scope again when a command starts or attaches. A tunnel socket checks exec
access when it resolves an imp for a new open.

impd closes exec and tunnel sockets and token-bound SSH connections on revocation of the credentials
they watch. Revocation signals remember removals, so a connection that finishes opening after
revocation closes too. Dashboard event streams end on logout, token removal, or session expiry, and
check visibility as they read events.

Public MCP reauthenticates requests and periodically verifies the bearer on open event streams.
Revocation can stop a command through its exec connection. A tool call can keep running after the
client loses the MCP response stream, so preserve the revocation signal on the exec connection.
