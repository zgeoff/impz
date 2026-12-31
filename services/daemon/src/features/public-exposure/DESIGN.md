# Who may reach an imp from the internet?

Read this before you change what a stranger can do with a public imp, or what a public imp can cost
the host.

`imps.expose` puts an imp at `https://<label>.<domain>` for anyone, behind a token, a password or
nothing. It needs `IMP_DOMAIN` and `IMP_PUBLIC_IP` on the host. `imps.unexpose` takes the imp off
again, and works without those settings, so an operator who removes them can still close an imp.

impd keeps only a sha256 digest of the credential. The answer to `imps.expose` is the one place that
shows the credential. A caller that loses the answer calls again and gets a new credential.

This feature decides who gets in, and which imps have a public DNS record.
[HTTPS](../https/DESIGN.md) holds the certificate, and lends its listeners and its DNS provider.

An imp is public while it has a row in `exposures`.

## What a request goes through

impd checks a request in this order, so a stranger never wakes an imp that asks for a credential:

1. The name must belong to a public imp. Any other name gets one 404 page, so nobody can tell a
   private imp from an imp that doesn't exist.
2. The credential must match. A request without one gets a challenge and doesn't count towards the
   limit for wrong credentials, so a stranger can't block the password prompt of a browser.
3. The imp must be under its limit for open requests.
4. An imp that sleeps must be under its limit for wakes.
5. The exposure must still be the same once the imp's turn comes, before the imp wakes.

When the exposure changes, impd also ends the requests and WebSockets that came in under the old
one.

[public-limits.ts](./public-limits.ts) holds the numbers. The limits count by imp. Behind a
container's network, every visitor can share one address, so a limit by address would lock everyone
out at once. The right credential passes even when the limit for wrong ones is used up, so a
stranger who guesses can't lock out the visitors who have it.
