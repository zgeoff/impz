# Auth

Every call into impd but the login, the logout and the wake proxy runs as a caller, and one resolver
decides the caller for the procedures, the exec and tunnel sockets, the upload and the MCP endpoint.
Some routes take only some of its sources, as [the dashboard session](#the-dashboard-session) and
[OAuth](#oauth) say. A caller has a scope and the imps it may reach, and the router checks both
before a handler runs. The wake proxy serves an imp's own pages to anything that can reach it, and
the tailnet's ACL is its boundary ([ingress](../network/ingress.md#the-wake-proxy)). The
[tokens guide](../../guides/tokens.md) covers making tokens and rules.

## Callers

The resolver tries three sources in order: a bearer token, then the dashboard's session cookie, then
a tailnet identity. A wrong bearer token is refused outright and never falls through to the cookie
or the tailnet, so a client that sent a bad token never runs as someone else. With none of the
three, the request gets a 401.

- **The root token** is made on impd's first start and kept in a file only root reads. It has full
  scope on every imp and lives outside the database.
- **A named token** has a scope, optional imp patterns, and SSH keys bound to it. impd keeps only
  its hash and shows the secret once, and only a host-wide `manage` caller may make, change or
  remove one.
- **An SSH key** bound to a token logs in as that token. A key in the authorized-keys file gives
  `exec` on every imp, since the file is the host owner's, as the root token is.
- **A tailnet identity** reaches the API with no token, when the owner sets rules for it.
- **An exec ticket** is single use and short-lived, and opens one exec socket on one imp, as the
  caller that asked for it.
- **A move ticket** opens nothing but its one move's steps
  ([moves](../storage/moves.md#one-live-copy)).
- **An OAuth grant** works only on the public MCP route.

Removing a token ends what it carries. Its SSH keys go with it, and so do the OAuth grants it
approved before impd 7. A revocation signal ends its live streams and closes its sockets. A grant to
a broker secret is no credential: it binds a secret to an imp
([the credential broker](../network/broker.md)).

## Scopes

Scopes nest: `read`, then `exec`, then `manage`. Each procedure in the API contract declares its
access rule in its oRPC metadata: the scope it needs and what it targets, which is the host, an imp
named in its input, an image, a grant, or nothing. A call that makes the session, such as the login,
declares that it needs no session instead. A procedure with no rule is refused to every caller, so a
new procedure is closed until someone writes its rule, and a contract test fails on it. The router's
middleware reads the rule from the procedure's metadata before input validation and before the
handler. The middleware reads each imp the call names, builds the call's target from its rule, and
asks `decide()`, over the caller's grants, whether the call may go on. A caller from before grants
holds one grant: its scope on all imps, or on its name patterns.

A refusal is `FORBIDDEN`. Its `data` holds a `reason`, which is `scope`, `imp_out_of_scope` or
`not_grantable` (the [tokens guide](../../guides/tokens.md#granting-secrets) lists them), and
`closest`, the grant of the caller that reaches the most of what the call touches, or `null`. An imp
that none of the caller's grants reaches, at any scope, fails as `NOT_FOUND`, the same as a name
that does not exist, so a caller learns nothing about imps it cannot see. An imp that a grant
reaches at a lower scope is `FORBIDDEN`. The refusal of an image builder imp stays a separate check
after `decide()`.

An imp target is checked against the caller's patterns by name, and a call that names a new imp,
such as a create or a fork, needs a pattern that covers the new name too. Exposing an imp and
joining it to a network or taking it off one need `manage` on that imp. Some calls are host-wide,
because what they touch is shared: tokens, secrets and grants, creating and deleting networks,
backups and the receiving side of a move.

An unnamed audit list shows a caller the rows of the imps that its grants reach at `read` or above.
A row of an imp that was destroyed since is matched by the name and project it recorded, so a grant
on owners or labels never reaches it. A caller with a grant on every imp sees every row, including
the rows that name no imp.

Grants have one exception: a scoped token can be given a list of secrets it may grant to its own
imps, so an agent can set up an imp without host-wide reach. Such a token may not fork or move an
imp, because a fork copies grants and a move carries them. A scoped token can also be given an image
ref prefix, so a service can add its own released images. Such a token may add an image whose name
is within its patterns and whose ref starts with the prefix and is pinned by digest, since a tag can
move after the owner trusted it. The same token may pin or unpin an image whose name is within its
patterns. For a pin, impd reads the ref from the image it holds, never from the call's input, and
takes the pin only when that ref starts with the prefix.

The set of target kinds is closed. Authorization stays a rule per procedure in the contract. When a
procedure needs a new kind of target, redesign authorization instead of adding one more kind and one
more token column.

## The dashboard session

The browser never holds an API token. A login takes a token once, the root token or a named one, and
sets a session cookie that acts with that token's scope. The cookie is HttpOnly and SameSite=Strict,
and behind TLS it takes the `__Host-` prefix, so no other name under the domain, an imp's included,
can set it. Its value names the token and an expiry, signed with a key derived from the root token,
so it survives an impd restart and a new root token ends every session. impd also checks on each
request that the token still exists.

The login and the logout are the contract's two procedures that need no caller. impd answers them
before it looks for one, and both refuse a request that does not come from the dashboard's own
origin. A logout clears both cookie names and ends the dashboard's open event streams.

SameSite alone is not enough here. Imps serve pages on other ports of impd's own host, and a browser
counts those as the same site, so an imp's page could call the API with the owner's session. To stop
that, the API takes the cookie only from the dashboard's own origin, by `Sec-Fetch-Site` or else by
an `Origin` that names impd, and no origin means no access. The exec, tunnel and MCP routes never
take the cookie: the dashboard gets exec tickets over the API instead. The proxy strips both cookie
names from every request it forwards to an imp. An imp's server can still set cookies for the host
and log the dashboard out by flooding the jar, but it cannot read or use the session.

## Tailnet identity

With rules set, impd asks Tailscale who is behind a connection's address and gives it the first rule
that matches by user, tag or any peer; no rule means no access. The address must be the client's
own: impd asks only about addresses in Tailscale's ranges, which the base firewall drops unless they
arrive on the tailnet interface ([networking](../network/networking.md#the-base-firewall)), and impd
treats none of the node's own addresses as a peer, since an imp's traffic out through the node would
otherwise get the node's tags. Over the HTTPS domain, the proxy hands the client's address to the
API in process, by a one-time handle it strips from every client request.

A tailnet identity is ambient: a browser on that machine sends it with every page's requests, as it
would a cookie. So impd takes it only when the `Host` names impd itself, which defeats DNS
rebinding, and only from impd's own origin or from a client that is not a browser.

## OAuth

The public MCP route lets a hosted assistant that can hold no imp token and cannot reach the tailnet
sign in with OAuth. The owner adds each client, and approves each sign-in with a passkey on the
consent page. A grant gets only the scopes and imps the consent names and holds no secrets. A grant
that a named token approved before impd 7 is never wider than that token and is checked against it
on every request, so removing the token ends every grant it approved. Access tokens are short-lived,
refresh tokens rotate on each use, and reusing a spent refresh token revokes the grant, because only
a stolen copy would be used twice. The route takes nothing as an identity but an access token from a
grant. The [MCP guide](../../guides/mcp.md#public-route) covers the setup.
