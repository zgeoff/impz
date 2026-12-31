# Sign-in

Sign-in owns the dashboard's browser sessions, and the OAuth clients, grants and passkeys behind the
public MCP route. The [sign-in design](../../../../../docs/design/features/sign-in.md) defines the
credentials and their lifetimes.

## How it meets access

Access reads each request's credentials. A session is a way in that sign-in adds to it: access asks
the added ways after a bearer token, which decides alone when a request carries one, and before the
tailnet. The composition root builds the session reader before access, because access takes its ways
in when it is made, and passes the same reader to this feature for the login.

`auth.login` and `auth.logout` need no caller, so nothing upstream has checked the request. Both
refuse a page of another origin themselves. An imp serves pages on other ports of the same host, and
a browser counts those as the same site.

## Ending a session

The cookie holds everything about a session, so impd stores nothing at a login. A logout stores the
session's ID, a hash of the cookie, until the cookie expires. The logout answers after that commit,
and the cookie stays when the commit fails.

Access checks a session in memory. The feature hands every stored ID to access's revocations in
`beforeImps`, before a listener opens. A logout hands over its own ID once it is stored, which also
closes what the session has open. A write that waited for its turn asks again, through the live
check that the way in puts on the principal.

## When an OAuth grant ends

A grant is a row of the library's `user` table, and that row decides. A write that waited for its
turn reads the row again in its own transaction, so it is refused even when the library didn't
report that the grant ended. The library's callback only closes what the grant has open.

An older grant was approved by an imp token, and gives nothing once that token is gone. impd can
stop between the token's removal and the grant's. The list then leaves the grant out, and the hourly
loop removes it.

## Changing OAuth clients, grants and passkeys

The OAuth library writes its own tables through its own connection, so its write can't share a
transaction with impd's check of the caller. Each change checks the caller in a transaction right
before it calls the library. A caller whose token is removed between the two still gets that one
change.
