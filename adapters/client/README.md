<div align="center">
  <h1>@impz/client</h1>

  <p>
    <a href="https://www.npmjs.com/package/@impz/client"><img src="https://img.shields.io/npm/v/@impz/client" alt="npm version"></a>
    <a href="https://github.com/zgeoff/impz/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  </p>

  <p>
    <a href="https://github.com/zgeoff/impz/blob/main/docs/guides/client.md">Client guide</a>
  </p>
</div>

**client** drives [impd](https://github.com/zgeoff/impz) from your code: create, fork and sleep
imps, run commands in them, and follow what changes, all typed.

It runs in Bun, in binaries that `bun build --compile` makes, in Node 22.6 or later, and in browsers
with `Promise.withResolvers`: Chrome 119, Firefox 121 and Safari 17.4 or later. CI checks each
release under Node, Bun and a compiled Bun binary.

## Install

```sh
npm install @impz/client
```

`@opentelemetry/api` is an optional peer. Install it too when your project type-checks its
dependencies (no `skipLibCheck`), because oRPC's type declarations name it.

## Usage

Connect with impd's URL and the token from `<IMP_DATA_DIR>/token`, which controls every imp on the
host. In a browser, leave `token` out and use a proxy that adds it. A path prefix on `url`, such as
`/impd/`, is kept, and `fetch` swaps the transport, for example to call an in-process app in tests:

```ts
import { createImpClient } from '@impz/client';

const imp = createImpClient({ url: 'http://localhost:7070', token: process.env.IMP_TOKEN });
```

Call any procedure of impd's API, such as `imps`, `checkpoints`, `events` or `system`:

```ts
const operation = await imp.imps.create({ name: 'dev', memoryMib: 2048 }); // returns at once
await waitForOperation(imp, operation.id); // returns once the imp runs, and throws if it fails
const checkpoint = await imp.checkpoints.create({ name: 'dev', label: 'clean' });
await imp.imps.fork({ source: 'dev', name: 'dev-2', checkpoint: checkpoint.id }); // from the checkpoint's disk
await imp.imps.sleep({ name: 'dev' });
await imp.imps.sleep({ name: 'shop/pr-142' }); // an imp in a project; a name input also takes an ID
```

Run commands, stream them, or open a shell. Without `stdin`, `run` closes stdin at once:

```ts
const result = await imp.run('dev', ['uname', '-a'], { stdin: 'hi' }); // { code, stdout, stderr }
const tail = await imp.openExec('dev', ['tail', '-f', '/var/log/app.log']); // tail.stdout streams
const shell = await imp.openConsole('dev', { cols: 80, rows: 24 });
const again = await imp.openAttach('dev', 'main', { wake: false }); // a named session
```

Wake an imp, build an image, and check the server:

```ts
await imp.requireAwake('dev', { retryUnavailable: { attempts: 3, delayMs: 500 } });
await imp.createImage('web', new Blob([tar]), { dockerfile: 'Dockerfile' }); // CreateImageOptions
const check = await imp.checkServer(); // { clientVersion, serverVersion, compatible, info }
await requireFeatures(imp, { grantableTokens: 'make the token without a grantable list' });
const features = await readFeatures(imp); // { imageOpStream: true, ... }
findMissingFeatures(info, ['publicEgress']); // ['publicEgress'] when impd lacks it
const version = CLIENT_VERSION; // this package's version
```

Follow events, across reconnects:

```ts
await watchEvents(imp, { onEvent: (event) => log(event), reconnect: { delayMs: 1000 }, signal });
```

Relay ports and run tools over impd's WebSockets, each with a `connect` that opens the socket:

```ts
const tunnel = openForwardTunnel({ baseUrl, token, name: 'dev', port: 5432, connect, ...handlers });
const forward = openReverseForward({ baseUrl, token, name: 'dev', guest, connect, onConnection });
const tool = await openToolExec({ baseUrl, token, name: 'dev', tool: 'tar', args, connect, ...io });
const session = openExecSession({ baseUrl, token, start, connect, onStarted, onOutput });
// 'ws://localhost:7070/exec'
const url = resolveImpdWebSocketUrl('http://localhost:7070', '/exec').href;
await readWithoutIdleLimit(request); // fetch, with Bun's 360 s idle limit lifted
```

Handle errors:

```ts
const [error, started] = await safe(imp.imps.start({ name: 'dev' }));
if (isDefinedError(error) && error.code === 'RAM_BUDGET_EXCEEDED') {
  console.error(error.data.requestedMib);
}
// OperationError (waitForOperation), ORPCError, ExecError, NoSessionError, InvalidStateError, InvalidResumeError,
// UnknownProcedureError (an older impd) and MissingFeatureError (requireFeatures)
if (readErrorStatus(error) === 401) {
  console.error('the token is wrong'); // the HTTP status of impd's answer, which an ORPCError lacks
}
```

Verify which imp sent a request, in your own service:

```ts
import { checkSessionImp, loadIdentityIssuers, verifyImpIdentity } from '@impz/client/identity';

const issuers = loadIdentityIssuers([hostA, hostB]);
const imp = await verifyImpIdentity(request.headers.get('imp-identity'), {
  issuers,
  audience: 'tasks.imp.internal',
  nowSeconds: Math.floor(Date.now() / 1000),
}); // { issuer, id, name } or null
checkSessionImp(imp, session); // { kind: 'allowed' } or { kind: 'refused', reason }
```

`CONSOLE_SHELL` and `EXEC_REQUIREMENTS` hold the console's shell script and the exec requirements
impd knows.

## Features

- **[Streams](https://github.com/zgeoff/impz/blob/main/docs/guides/client.md#stream-a-command):**
  exec, consoles and named sessions that outlive the socket and resume where they left off.
- **[Waking](https://github.com/zgeoff/impz/blob/main/docs/guides/client.md#wake-an-imp):**
  `requireAwake` wakes, boots or returns an imp, and can wait out an impd restart.
- **[Events that resume](https://github.com/zgeoff/impz/blob/main/docs/guides/client.md#watch-events):**
  `watchEvents` resumes from its cursor, across impd restarts.
- **[Older impd](https://github.com/zgeoff/impz/blob/main/docs/guides/client.md#features):**
  `checkServer` compares versions. Run `requireFeatures` before a call: it throws when impd lacks a
  flag the call needs.
- **[Imp identity](https://github.com/zgeoff/impz/blob/main/docs/guides/imp-identity.md):** a
  service can prove which imp sent a call.

## Documentation

Read [the client guide](https://github.com/zgeoff/impz/blob/main/docs/guides/client.md) for streams,
sessions, errors, features and versions, and
[images](https://github.com/zgeoff/impz/blob/main/docs/guides/images.md) for `createImage`.
