# Test a client with a stand-in impd

Start with the [Bun test example](../../packages/testing/README.md#usage). Add a fault to check how
your client handles a failure. Start a stand-in guest to test a TCP reverse forward. To import
`@impz/client` in your tests, add the matching version as a direct dev dependency.

## Control the test daemon

Use `impd.url` to test faults through the proxy. Use `impd.impdUrl` to reach impd directly.

```ts
import { createImpClient } from '@impz/client';
import { TEST_TOKEN } from '@impz/testing';

const client = createImpClient({ url: impd.url, token: TEST_TOKEN });
await impd.fireTicker('idle');
```

Replace `idle` with the label of the pending job you want to run.

## Inject faults

Use slash-separated procedure names such as `imps/sleep`. Trigger each fault with your client before
clearing it.

```ts
const refusal = impd.fail('imps/sleep', { code: 'CONFLICT', status: 409 }, { times: 1 });
const timeout = impd.stall('imps/list');
```

```ts
refusal.clear();
timeout.clear();
impd.clearFaults();
```

Use these calls in separate tests for connection failures.

```ts
impd.dropConnections();
impd.freeze();
impd.thaw();
impd.refuseExec({
  code: 'PRECONDITION_FAILED',
  message: 'Broker unavailable',
  data: { reason: 'broker_not_ready' },
});
impd.closeTunnels(4001, 'tunnel gone');

const calls = impd.calls;
```

- For a raw HTTP response, pass `{ status: 502, body: 'bad gateway' }` to `fail`. Use `times` to
  limit matches, `when` to filter by decoded input, and `readErrorStatus(error)` to check the
  status.
- Abort a stalled call or stop impd to end the wait. Clearing a fault affects future calls.
- Expect WebSockets to close with `1006` after a drop. Freeze the proxy to pause WebSocket traffic
  and hold HTTP responses until you thaw the proxy.
- Expect the next exec WebSocket to receive the refusal and close.
- Read the procedure, decoded input and Authorization header of each recorded RPC call in
  `impd.calls`.

## Sign an identity token

```ts
import { loadIdentityIssuers, verifyImpIdentity } from '@impz/client/identity';
import { IDENTITY_HEADER, createTestIdentityIssuer } from '@impz/testing/identity';

const issuer = await createTestIdentityIssuer({ issuer: 'test-host' });
const audience = 'reports.example';
const nowSeconds = 1_800_000_000;
const claims = { id: 'imp-42', name: 'reporter', audience, nowSeconds };
const token = await issuer.signToken(claims);
const forged = await issuer.forge(claims);
const retired = issuer.retire(nowSeconds);
const headers = new Headers({ [IDENTITY_HEADER]: token });

const identity = await verifyImpIdentity(headers.get(IDENTITY_HEADER), {
  audience,
  issuers: loadIdentityIssuers([issuer.document]),
  nowSeconds,
});
```

Verify `forged` against `issuer.document` to test a wrong signature. Verify `token` against
`retired` to test key retirement. Pass `iat` or `exp` in seconds to test time checks.

## Connect to a reverse forward

Add these imports to the [first example](../../packages/testing/README.md#usage).

```ts
import { openReverseForward } from '@impz/client';
import { TEST_TOKEN } from '@impz/testing';
```

Add the forward after you create the imp, inside the same test.

```ts
const guest = await impd.startGuest('worker');
const forward = openReverseForward({
  baseUrl: impd.url,
  token: TEST_TOKEN,
  name: 'worker',
  guest: { network: 'tcp', port: 4400 },
  connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
  onConnection: (accept) => {
    const relay = accept({
      onData: (data) => relay.send(data),
      onEof: () => relay.sendEof(),
      onClose: () => {},
    });
  },
});

onTestFinished(forward.stop);
await forward.listening;

const stream = await guest.connect(4400);
const reply = Promise.withResolvers<string>();

stream.once('data', (data: Uint8Array) => {
  reply.resolve(new TextDecoder().decode(data));
});
stream.end('hello');

const echoed = await reply.promise;

expect(echoed).toBe('hello');
```

Read and write the duplex stream as you would from a process in the guest. The relay carries bytes
and EOFs in both directions. Destroy the stream to simulate a reset. Request port `0` to get a free
port. If you open a second forward on a port in use, the request fails. Expect the forward to end as
`lost` when the imp sleeps or you remove it. Open a new forward after waking the imp.

Use a real impd host to test commands, file copies, guest egress, Unix socket or SSH agent
forwarding, privileged port checks, and limits or timeouts for connections waiting to pair. The
stand-in guest relays TCP reverse forwards, and the stand-in broker refuses upstream tunnel targets.

## Configuration

Pass impd settings to `startTestImpd` in `env`. Use `onLog` to capture log lines. For ACME
certificate orders, install the optional peer `acme-client`. For OpenTelemetry export, install the
optional OpenTelemetry peers from the package manifest. To test client compatibility, set `version`
to override the version in the proxy's `system.info` and `system.features` replies. Set `features`
to merge flags into `system.features`. See [host settings](./install.md#change-host-settings) for
daemon settings.
