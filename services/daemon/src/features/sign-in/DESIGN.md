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

## Changing OAuth clients, grants and passkeys

The OAuth library writes its own tables through its own connection, so its write can't share a
transaction with impd's check of the caller. Each change checks the caller in a transaction right
before it calls the library. A caller whose token is removed between the two still gets that one
change.
