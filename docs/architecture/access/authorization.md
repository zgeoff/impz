# Authorization

impd identifies the caller, then checks whether the caller has a grant that covers both the
operation's scope and the resources it targets on the host or on an imp. Even after impd admits a
control API write, it can reject the write when it checks the credential at the lock or before
writing. For an open connection, impd uses that protocol's checks and revocation signals.

A principal is the caller impd derives from a credential. It includes a stable identity where one
exists, the grants impd checks, and the credential IDs and expiry impd uses to end access. Each
access grant pairs a scope with the resources it covers.

See [guest session lifetimes](../guests/sessions.md),
[how imps use host-held credentials](../network/guest-credentials.md), and
[how hosts hand over an imp](../storage/moves.md).

## Caller identity

On the control listener, impd tries bearer authentication before a dashboard session or a tailnet
peer. If impd recognizes a bearer header but the token is invalid, it rejects the request. The
caller cannot fall back to a dashboard session or tailnet identity. impd keeps the host's root token
outside the token table and grants it `manage` on `all`. For a token it issues through the API, impd
stores a hash and returns the secret at creation.

impd uses a dashboard cookie to verify a token ID until the cookie expires. It looks up the token's
current grants and accepts the cookie only on routes that enable it and pass the same-origin check.
A page served by an imp on another port can be same-site with the dashboard, so a same-site check
alone would give the page access to the dashboard's credential.

For tailnet access, impd requires a known host and checks any supplied origin against the request
host and port. When the browser sends site metadata, impd requires it to indicate same-origin or
direct navigation. impd uses the connected peer address or redeems a one-use handle from its own
proxy over loopback, so a caller cannot set the peer address through a forwarded header. impd
excludes the host's own tailnet addresses and applies the first configured rule that matches the
peer resolved by Tailscale. Require a stable node ID before a tagged node can hold a lease or own an
imp, because a later node can take its name.

When a caller uses a token-bound SSH key, the gateway uses the token's principal and treats the key
binding as an additional credential it can revoke. The gateway checks the binding before the host's
`authorized_keys`, where listed keys have unrestricted imp access. impd refuses to unbind a key
while the file lists it, because the next login could otherwise gain access through the file.

For public `/mcp` requests, impd verifies the OAuth or service bearer token on that route. An OAuth
grant carries the scope and imp limits the user approved. Check a legacy grant against its approving
token's compatibility summary. Require a configured client for a service credential and use that
client's imp limits. Keep the MCP session tied to its credential and pass the current request's
principal to RPC. Use scope for tool discovery and check the target in RPC when the caller invokes a
tool.

In production, require a tailnet connection for host-to-host moves and authenticate the request's
issuer with a trusted signing key. Check that the peer issuer matches the issuer allowed by the
ticket. Make that check alongside any phase and deadline checks, even on calls that can settle the
move after expiry.

## Scope and reach

Declare access on the RPC contract. impd refuses calls to caller-facing procedures without an access
rule. The scopes in order of increasing access are `read`, `exec`, and `manage`. Each includes the
scopes below it. Require a single grant that covers both the scope and the target. A caller with
`manage` on one project and `read` on another cannot combine the two to manage both. For a host
target, require a grant on `all` at the scope the contract specifies.

Match the selector's project, owner, label, and name conditions against the imp's stored attributes.
A name selector with no projects reaches only imps outside a project. This preserves the reach of
older tokens and other callers that supply scope and name patterns as a single grant. When a token
has explicit grants, use only those grants for RPC target checks. The compatibility summary combines
the highest scope with all the name patterns, which can describe authority beyond any single grant.

Check the imp as it would be after the call as well as the imp the caller names. For a placement
change, one grant must cover the imp both before and after the change. For a fork, check the source
and destination separately. Use the source's project and labels where the caller leaves them out.
Require a grant on `all` for an unnamed create because impd chooses the name.

Check what else the caller would gain access to by creating an imp. If the caller specifies
networks, require `manage` on `all` because the imp can reach others on those networks. To create
from a template, require `manage` on the imp whose ID the template records as its source, or
host-wide authority when that imp is gone or the source is unknown. Use the same resolved image for
the check and for creation, so changing an alias cannot swap in another template.

A caller with a scoped token and an image reference prefix can add an image by reference if the
token's grants cover the image name and the registry reference matches the prefix. Require a digest
on that path so retagging cannot change what impd pulls. Publishing a template from an imp requires
host-wide authority.

Check what the caller can see as well as what they can change. RPC returns `NOT_FOUND` when the
caller names an imp they cannot read. RPC can return `FORBIDDEN` when the caller can see the imp but
lacks the authority for the operation. Filter lists and event payloads by imp identity and
attributes, so two imps with the same name cannot share visibility by accident. Only host managers
can see event rows that impd cannot associate with an imp. A caller keeps ownership of a lease
across credentials that prove the same principal's identity. A user who can read an imp sees only
their own lease details unless they have host-wide `manage`.

To read an operation, a caller needs `read` on its imp, and to cancel it, `manage`. Once the imp is
gone, show the operation only to a caller with host-wide `manage` and to the principal that started
it, if that principal has a stable ID. Return `NOT_FOUND` to anyone else.

## Authority at the write

Keep the resolved imp ID and the placement used for admission while the operation waits. Use the ID
so a reused name cannot redirect the operation. Where the service compares placement under the imp
lock, return `CONFLICT` before acting if the project or labels changed. Run the write guard after
the lock or storage wait it covers, so callers whose credentials were removed or expired while
queued cannot act on the earlier decision.

The write guard checks the current time and any rows that back the credential. It returns
`UNAUTHORIZED` if a backing row is missing and `FORBIDDEN` if the credential has expired. If a
token, dashboard session, or bound key draws grants from a token row, impd returns the current
grants, secret delegation list, and image reference prefix. Keep the check in the transaction when
the write depends on those rows. If the operation checks access again, use what the guard returned.
For example, check the destination when inserting a new imp. When creating a token, check that a
single current grant covers each grant the caller wants to issue.

To delegate a secret, a scoped manager needs authority over the imp and a delegation entry for the
secret's current generation. When someone rebinds the secret, the generation changes and the old
entry can no longer authorize the binding. Recheck the manager's authority and the delegation entry
in the grant transaction. OAuth and service callers cannot grant or revoke secrets, and callers with
a secret delegation list cannot fork or move an imp. When a caller with full rights forks an imp, an
OAuth or service caller included, the fork gets the grants of its source.

## Open connections

A short-lived, single-use exec ticket proves the right to open a connection for one imp ID. A
browser can present the ticket without putting its bearer token in the URL. When a caller redeems
the ticket, impd checks revocation, reloads token-backed grants where applicable, and checks current
exec access to the imp. Check scope again on an exec socket when a command starts or attaches. Check
exec access on a tunnel socket when resolving an imp for a new open. On an SSH connection, check
exec access against the imp's current project and labels before each program, each forward, and each
connection a guest program makes through a forward. What is already running keeps running.

To accept a reverse tunnel connection, use the same principal and credential that opened the
listener. If your tagged tailnet node has no stable ID, you can still forward a local port into an
imp. You get `FORBIDDEN` on reverse listen and `NOT_FOUND` on accept.

impd closes exec and tunnel sockets and token-bound SSH connections when any credential they watch
is revoked. impd records removals in the revocation signals so it can close a connection even if it
finishes opening after revocation. A logout revokes its own dashboard session and no other, and impd
stores it, so a copy of the cookie stays refused after a restart. Dashboard event streams end on
logout, token removal, or session expiry, and impd checks visibility as it reads events.

Public MCP reauthenticates requests and periodically verifies the bearer on open event streams.
Revocation can stop a command through its exec connection. A tool call can keep running after the
client loses the MCP response stream, so preserve the revocation signal on the exec connection.
