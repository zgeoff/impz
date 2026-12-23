# Test a client with a stand-in impd

Start with the [Bun test example](../../testing/testing/README.md#usage). Answer commands with a
handler, stub the images your code adds, and add a fault to check how your client handles a failure.
To import `@impz/client` in your tests, add the matching version as a direct dev dependency.

## Control the test daemon

Send your client's calls to `impd.url`, or use `impd.client`, to test faults through the proxy. Use
`impd.impdUrl` to reach impd directly.

```ts
import { createImpClient } from '@impz/client';
import { TEST_TOKEN } from '@impz/testing';

const client = createImpClient({ url: impd.url, token: TEST_TOKEN });
await impd.fireTicker('idle');
```

Replace `idle` with the label of the pending job you want to run.

## Run commands

Pass `guest.exec` to answer the commands your client runs. Every imp gets a stand-in guest when you
create it.

```ts
import { createReadyImp, startTestImpd } from '@impz/testing';

const impd = await startTestImpd({
  guest: {
    exec: (run) => {
      run.stdout.write(`ran ${run.argv.join(' ')}`);

      return { code: 0 };
    },
  },
});

onTestFinished(impd.stop);

await impd.seedImage('ubuntu');
await createReadyImp(impd.client, { name: 'worker', image: 'ubuntu' });

const result = await impd.client.run('worker', ['uname', '-a']);
```

The stand-in runs no program. Write what each command does in your handler, and spawn a process
there when the test needs a real one. Read the command from `run.argv`, `run.env`, `run.cwd` and
`run.stdin`, and return its exit.

- To hold a command open, return a promise that stays pending.
- To let your client's signal end a command, return the signal's number from `run.onSignal`. If your
  handler ignores the signal, the command keeps running.

  ```ts
  exec: async (run) => {
    const signal = await new Promise<number>((resolve) => run.onSignal(resolve));

    return { code: 0, signal }; // the client gets { code: null, signal: 'SIGTERM' }
  };
  ```

- Stop your own work when `run.closed` aborts. It aborts when the connection ends, when the imp
  sleeps, stops or is removed, and when impd stops.
- To cut a command off as a dying guest does, call `run.drop()`. Your client's call rejects.
- To fail a command, return its exit code, such as `{ code: 1 }`.
- If your handler throws, your client's call rejects, and so does `impd.stop()`, with the error. You
  need no `catch` around a wait that takes `run.closed` as its signal, because an `AbortError`
  thrown once `run.closed` aborts doesn't count. An error thrown after `impd.stop()` has settled
  reaches the test runner as an uncaught error.
- If you don't pass `guest.exec`, each command fails with an error that asks for it.
- To play a program in a terminal session, answer the command as usual, and read the session's name
  from `run.session`. Your client can detach, attach again, resume from an offset and read a log,
  and a sleep and a wake keep the session. In a session, `run.closed` aborts only when the session
  is killed, or when its imp stops, restores or is deleted. If you stop an imp that sleeps,
  `run.closed` aborts at the imp's next start, or on `impd.stop()`. If you delete it, `run.closed`
  aborts on `impd.stop()`.
- Don't expect a sleep to freeze your handler. Your client sees at the wake what the handler wrote,
  and any exit it returned, while the imp slept. The offsets of your client's attach count that
  output.

## Add images

Say what a registry holds with `stubImage`, then add the reference through impd's own API.

```ts
const digest = `sha256:${'a'.repeat(64)}`;

impd.stubImage('registry.example/tools:1', { digest });

await impd.client.images.add({ name: 'tools', ref: 'registry.example/tools:1' });
await createReadyImp(impd.client, { name: 'worker', image: 'tools' });
```

- impd checks the image's name, your client's token and the reference as on a real host. It pulls
  nothing and runs no Docker.
- If you add a reference that you didn't stub, the add fails with impd's missing-image error. Image
  builds fail.
- After the first add, `images.list` also shows impd's builder image, `imp-builder`.
- The image's disk is a file of a few bytes, so an imp that you create from it can take any
  `diskMib` that impd allows.

impd copies disks with GNU `cp` on your machine, so install it before you create or fork an imp.
Install GNU `tar` too before you add an image.

## Inject faults

Name a procedure, such as `imps/sleep`, or a path that starts with `/`, such as `/health`. Trigger
each fault with your client before clearing it.

```ts
const refusal = impd.fail('imps/sleep', { code: 'CONFLICT', status: 409 }, { times: 1 });
const timeout = impd.stall('imps/list');
const unhealthy = impd.fail('/health', { status: 503, body: { ready: false } });
```

```ts
refusal.clear();
timeout.clear();
unhealthy.clear();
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
- Read the method, path, Authorization header and body text of each request and WebSocket upgrade in
  `impd.requests`.
- Add a fault on a path before your client starts an upload to answer it while the upload is still
  open. Read what had arrived by then in `impd.requests`.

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

## Play a server in the imp

Pass `guest.dial` to answer the connections that a client opens to a port or a Unix socket in the
imp, such as those of `impz proxy`. Return the server's side of the connection as a duplex stream.

```ts
import { PassThrough } from 'node:stream';

const impd = await startTestImpd({
  guest: {
    dial: (dial) => {
      if (dial.port !== 5432) {
        throw new Error(`nothing listens on port ${dial.port}`);
      }

      return new PassThrough(); // sends back what it reads
    },
  },
});
```

- To refuse a connection, throw. Your client gets the code `DIAL_FAILED` and your error's message.
- To reset a connection, destroy the stream.
- Match `dial.port` for a forward to `localhost` or to `::1`, because the handler can't tell the two
  apart.
- If you don't pass `guest.dial`, each connection is refused.

## Connect to a reverse forward

Add these imports to the [first example](../../testing/testing/README.md#usage).

```ts
import { openReverseForward } from '@impz/client';
import { TEST_TOKEN } from '@impz/testing';
```

Add the forward after you create the imp, inside the same test. `startGuest` returns the guest that
the imp got when you created it.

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
port. To forward a Unix socket, pass `{ network: 'unix', path: '/tmp/app.sock' }` as the guest, and
connect with that path. If you open a second forward on a port in use, the request fails. Expect the
forward to end as `lost` when the imp sleeps or you remove it. Open a new forward after waking the
imp.

Use a real impd host to test file copies, who may open a socket in the imp, a forward to a folder
that isn't there, the wake proxy with an app behind it, guest egress, clock control, image builds,
and limits or timeouts for connections waiting to pair. Test there what a full-screen program looks
like to a client that attaches, because the stand-in guest replays the last output of a session as
it was written. The stand-in guest runs your handlers and relays forwards, and the stand-in broker
refuses upstream tunnel targets.

## Configuration

Pass impd settings to `startTestImpd` in `env`. Use `onLog` to capture log lines. For ACME
certificate orders, install the optional peer `acme-client`. For OpenTelemetry export, install the
optional OpenTelemetry peers from the package manifest. To test client compatibility, set `version`
to override the version in the proxy's `system.info` and `system.features` replies. Set `features`
to merge flags into `system.features`, and `isEgressEnforced` to set what `system.info` reports for
egress enforcement. See [host settings](./install.md#change-host-settings) for daemon settings.
