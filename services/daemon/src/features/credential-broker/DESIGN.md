# Credentials that a guest never sees

Read this before you change how a guest's request gets its credential. The broker is a proxy on the
host. It finds out which imp is calling, asks
[secrets and grants](../../../../../docs/design/services/secrets-and-grants.md) for a finished
credential, adds it and sends the request on.
[Guest credentials](../../../../../docs/architecture/network/guest-credentials.md) holds the rules
for grants, admission and the audit.

## The parts

| Folder      | Job                                                                                                                   |
| ----------- | --------------------------------------------------------------------------------------------------------------------- |
| `audit/`    | the rows of the requests sent and refused, and the caps on how many are kept                                          |
| `identity/` | the signing key of the host, and the tokens that name an imp to a service                                             |
| `guest/`    | the certificate bundle and the variables that a guest's programs need                                                 |
| `tls/`      | the certificate authority, one TLS server for each lease and host, and the forwarding of each request to the far side |
| `proxy/`    | the listener that guests connect to, the plain tunnels and the count of refused requests                              |

A folder imports only itself and the ones above it in this table. `broker-service.ts` joins them.
`create-credential-broker-part.ts` answers the `audit.list`, `audit.refused` and `identity` calls.

## Who is calling

The address of the guest is the only proof of who calls, and an address can pass to another imp. So
the broker reads the lease of the address when a connection arrives. It checks that lease again
before it refuses a `CONNECT`, starts to dial the far side, or adds a credential to a request. When
the lease is gone, it closes the connection or refuses the request. It writes no audit row for that
refusal, because the address may belong to another imp by then.

A request that was sent on before the lease ended can still finish. Its audit row names the imp that
sent it.

## When the guest goes

A VM that has ended closes none of its connections, and a sleeping imp keeps its lease. So the
broker follows the imps, and closes every connection that a guest had open when its VM ends. A VM
that dies in the middle of a start may never be named in the imp's row, so the broker closes what is
open before each start too.

A request that waits for its credential when its guest goes is never sent on. The broker checks that
the guest is still there just before each send, and writes no audit row when it isn't.

Before an address goes to another imp, `endLease` closes the connections from it. It then opens a
connection of its own to the listener. The kernel hands connections over in the order they came, so
once this one arrives, no earlier one is left waiting.

## The certificate in the guest

A guest must trust the authority of this host before its programs can use the broker. The
`broker_trust` table holds the certificate that this host last installed in each imp. A start
installs only when an imp has a grant and that row differs, such as at its first start or after a
move. The programs that already run then get a working certificate too.

The row can't prove what is on the disk, because a checkpoint restore can take the certificate away.
So the first command that needs the broker in each new VM installs again, whatever the row says. An
install of the same certificate writes nothing in the guest.

The broker writes the row after the install, so impd installs again when it dies between the two. A
failed install never fails the start. The broker stores a `broker.setup-failed` event, and the next
command into the imp tries again.

## Files on the host

The broker keeps its files under `broker/` in the data folder. Only impd reads them.

| Folder      | Holds                                                              | When it is lost                                                        |
| ----------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `ca/`       | the authority that signs the certificate of each host              | impd makes a new one, and a guest gets it at its next start or command |
| `identity/` | the signing key, and the next one while a change of key is waiting | impd makes a new key, and services must read it again                  |
| `run/`      | the sockets of the TLS servers                                     | nothing is lost, because each start empties it                         |

## Done when

A ticked line names the test that proves it. An open line has no test yet that proves all of it.
Find what the line asks for in
[the design](../../../../../docs/design/features/credential-broker.md). A test file's path starts in
`services/daemon/src/` unless the line gives the whole path.

- [x] `it sends nothing for a guest whose address passed to another imp during a wait` in
      `features/credential-broker/broker-service.test.ts`
- [x] A tunnel that was dialling when the policy got narrower is closed:
      `it closes the connection to the tunnel target when the guest is cut off as the target connects`
      in `features/credential-broker/proxy/broker-front.test.ts`
- [x] `it installs this host's certificate in a granted guest that arrives with its memory` in
      `features/credential-broker/broker-service.test.ts`
- [x] `it installs again in a new VM after a checkpoint restore` in
      `features/credential-broker/broker-service.test.ts`
- [x] `it leaves the imp running and stores an event when the install fails` in
      `features/credential-broker/broker-service.test.ts`
- [x] `it installs once more after a kill between the install and its row` in
      `features/credential-broker/broker-service.test.ts`
- [x] `it keeps a slot taken while a connection of its old guest is open` in
      `features/credential-broker/proxy/create-broker-proxy.test.ts`
- [x] `it closes a websocket when its grant goes, before the revoke answers` in
      `features/credential-broker/proxy/create-broker-proxy.test.ts`
- [x] At most 1000 rows of a kind are kept for one imp: `it keeps the newest sent rows of each imp`
      and `it keeps the newest refused rows of each imp` in
      `features/credential-broker/audit/write-audit-entry.test.ts`
- [x] `it ends a sleeping guest's connections, and none of the guest that wakes` in
      `features/credential-broker/proxy/create-broker-proxy.test.ts`
- [x] `audit.list` for all imps shows a removed imp's rows to a caller whose grant selects only the
      imp's project, or only the name of an imp in no project:
      `#audit.list keeps showing the broker entries of a destroyed project imp to a grant naming that project only`
      and
      `#audit.list keeps showing the broker entries of a destroyed plain imp to a names grant matching its name`
      in `features/credential-broker/create-audit-procedures.test.ts`
- [x] `#audit.list keeps showing the broker entries of a destroyed imp to a grant on its labels` in
      `features/credential-broker/create-audit-procedures.test.ts`
- [x] `#audit.list keeps showing the broker entries of a destroyed imp to a grant on its owner` in
      `features/credential-broker/create-audit-procedures.test.ts`
- [x] `it names IMP_IDENTITY_ISSUER when no issuer is set`:
      `#identity.jwks names IMP_IDENTITY_ISSUER when no issuer is set` and
      `#identity.stageKey names IMP_IDENTITY_ISSUER when no issuer is set` in
      `features/credential-broker/create-credential-broker-part.test.ts`
- [x] The listed tests that are kept pass against the new folder:
      `it closes a granted connection whose lease retires while its head arrives, and opens no terminator`
      and `it records no audit row for a connection from a slot with no imp` in
      `features/credential-broker/proxy/broker-front.test.ts`,
      `it leaves the bundle file as it was when the same bundle is installed again` and
      `it tries a failed install again on the next exec` in
      `features/credential-broker/guest/guest-trust.test.ts`, and
      `it mints no token for a request the grant’s filter refuses` in
      `features/credential-broker/tls/create-forwarder.test.ts`
- [x] On real Firecracker, `scripts/test-e2e.sh --only connectors` passes: both tests in
      `services/daemon/e2e/journey-connectors-github.test.ts` and the one in
      `services/daemon/e2e/journey-connectors-custom.test.ts`
