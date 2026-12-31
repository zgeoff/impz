# Credentials that a guest never sees

Read this before you change how a guest's request gets its credential. The broker is a proxy on the
host. It finds out which imp is calling, asks
[secrets and grants](../../../../../docs/design/services/secrets-and-grants.md) for a finished
credential, adds it and sends the request on.
[Guest credentials](../../../../../docs/architecture/network/guest-credentials.md) holds the rules
for grants, admission and the audit.

## The parts

| Folder      | Job                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------- |
| `identity/` | the signing key of the host, and the tokens that name an imp to a service                   |
| `guest/`    | the certificate bundle and the variables that a guest's programs need                       |
| `tls/`      | the certificate authority, one TLS server for each lease and host, and what goes on from it |
| `proxy/`    | the listener that guests connect to, the plain tunnels and the count of refused requests    |

A folder imports only itself and the ones above it in this table. `broker-service.ts` joins them.

## Who is calling

The address of the guest is the only proof of who calls, and an address can pass to another imp. So
the broker reads the lease of the address when a connection arrives, and again after each wait. When
the lease is gone, it closes the connection with no answer and no audit row, because nobody knows
whose row it would be.

Before an address goes to another imp, `drainSource` closes the connections from it. It then opens a
connection of its own to the listener. The kernel hands connections over in the order they came, so
once this one arrives, no earlier one is left waiting.

## Files on the host

The broker keeps its files under `broker/` in the data folder. Only impd reads them.

| Folder      | Holds                                                              | When it is lost                                               |
| ----------- | ------------------------------------------------------------------ | ------------------------------------------------------------- |
| `ca/`       | the authority that signs the certificate of each host              | impd makes a new one, and a guest gets it at its next command |
| `identity/` | the signing key, and the next one while a change of key is waiting | impd makes a new key, and services must read it again         |
| `run/`      | the sockets of the TLS servers                                     | nothing: each start empties it                                |
