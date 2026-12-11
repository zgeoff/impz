<div align="center">
  <h1>@impz/testing</h1>

  <p>
    <a href="https://www.npmjs.com/package/@impz/testing"><img src="https://img.shields.io/npm/v/@impz/testing" alt="npm version"></a>
    <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  </p>

  <p>
    <a href="../../docs/README.md">Documentation</a>
  </p>
</div>

**@impz/testing** runs impd, the imp host daemon, in your Bun test process with stand-ins for VMs
and host services so you can test calls to impd without a KVM host.

## Install

Use Bun 1.4.3 or later and run the test daemon on Linux. Bun installs the matching version of
`@impz/client` with the package.

```sh
bun add --dev @impz/testing
```

## Usage

### Create an imp

Save this as `imp.test.ts` and run it with `bun test imp.test.ts`.

```ts
import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing';

test('it creates an imp from a test image', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('alpine');
  await impd.client.imps.create({ name: 'worker', image: 'alpine' });

  const imp = await impd.client.imps.get({ name: 'worker' });

  expect(imp.name).toBe('worker');
});
```

Register `impd.stop` with `onTestFinished` as soon as impd starts. Bun then stops the daemon and
removes its temporary data even if the test fails. If you create your own client, use `impd.url`
for the loopback URL and `TEST_TOKEN` for the root token. `impd.client` uses the same token. To
bypass the fault proxy, use `impd.impdUrl`. Run a pending periodic job with
`await impd.fireTicker(label)`.

### Inject faults

Use slash-separated procedure names when you set a fault or inspect `impd.calls`.

```ts
impd.fail('imps/sleep', { code: 'CONFLICT', status: 409 }, { times: 1 });
```

- To test error handling, pass a defined oRPC error or a raw response such as
  `{ status: 502, body: 'bad gateway' }`. Read the HTTP status with `readErrorStatus(error)` from
  `@impz/client`. Use `times` to limit matches and `when` to filter by decoded input.
- To test a timeout, call `impd.stall('imps/list')`. Abort the client call or stop impd to end the
  wait. Call `clear()` on the fault handle to remove one RPC fault or `impd.clearFaults()` to remove
  all RPC faults. Clearing a fault affects future calls.
- To test a lost connection, call `impd.dropConnections()`. The proxy destroys open client
  connections, including idle HTTP connections. WebSocket clients see an abnormal close (`1006`).
  To test how your client handles silence, call `impd.freeze()` to pause WebSocket traffic and hold
  HTTP responses. Call `impd.thaw()` to resume traffic and release the responses.
- To test an exec refusal, call
  `impd.refuseExec({ code: 'PRECONDITION_FAILED', message: 'Broker unavailable', data: { reason: 'broker_not_ready' } })`.
  The proxy sends the error frame on the next exec WebSocket and closes that socket. To close open
  tunnel control sockets with a specific code, call `impd.closeTunnels(4001, 'tunnel gone')`.
- To check what your client sent, read `impd.calls`. Each recorded oRPC call includes its procedure,
  decoded input and Authorization header.

### Sign an identity token

If your test imports the verifier, declare the matching `@impz/client` as a direct dev dependency.

```ts
import { loadIdentityIssuers, verifyImpIdentity } from '@impz/client/identity';
import { IDENTITY_HEADER, createTestIdentityIssuer } from '@impz/testing/identity';

const issuer = await createTestIdentityIssuer({ issuer: 'test-host' });
const audience = 'reports.example';
const nowSeconds = 1_800_000_000;
const token = await issuer.signToken({ id: 'imp-42', name: 'reporter', audience, nowSeconds });
const headers = new Headers({ [IDENTITY_HEADER]: token });

const identity = await verifyImpIdentity(headers.get(IDENTITY_HEADER), {
  audience,
  issuers: loadIdentityIssuers([issuer.document]),
  nowSeconds,
});
```

To check that your verifier rejects a token signed with a different key, call
`await issuer.forge(claims)`. The forged token keeps the same issuer and key ID. Use
`issuer.retire(at)` in place of `issuer.document` to test key retirement. To test when a token was
issued or when it expires, pass `iat` or `exp` in seconds.

### Connect to a reverse forward

Create the imp and start its stand-in guest. Use `openReverseForward` from `@impz/client` to open a
TCP reverse forward, then await `forward.listening` before calling `guest.connect(port)`.

```ts
const guest = await impd.startGuest('worker');

// Once the forward is listening on guest port 4400:
const stream = await guest.connect(4400);
```

Read and write the duplex stream as you would from a process in the guest. The relay carries bytes
and EOFs in both directions. Destroy the stream to simulate a reset. Request port `0` to get a free
port. If you open a second forward on a port in use, the request fails. When the imp sleeps or you
remove it, the forward ends as `lost`. Open a new forward after waking the imp.

Use a real impd host to test commands, file copies, guest egress, Unix socket or SSH agent
forwarding, privileged port checks, and limits or timeouts for connections waiting to pair. The
stand-in guest relays TCP reverse forwards, and the stand-in broker refuses upstream tunnel targets.

## Features

- **Daemon tests.** Test the impd API and imp lifecycle in a Bun process.
- **Fault injection.** Test how your client handles failed requests and broken connections.
- **Test identity tokens.** Test your verifier without starting impd.

## Configuration

Pass impd settings to `startTestImpd` in `env`. Use `onLog` to capture log lines. For ACME
certificate orders, install the optional peer `acme-client`. For OpenTelemetry export, install the
optional OpenTelemetry peers from the package manifest. To test client compatibility, set `version`
to override the version in the proxy's `system.info` and `system.features` replies. Set `features`
to merge flags into `system.features`. For the settings impd reads, see the
[daemon config](../daemon/src/config.ts).

## Documentation

See the [impz docs](../../docs/README.md) and the
[architecture overview](../../docs/architecture/overview.md).
