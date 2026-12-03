# @impz/client

A typed client for [impd](https://github.com/zgeoff/impz), the imp host daemon. It runs in Bun, in
binaries that `bun build --compile` makes, in Node 22.6 or later, and in browsers with
`Promise.withResolvers`: Chrome 119, Firefox 121 and Safari 17.4 or later. CI checks each release
under Node, Bun and a compiled Bun binary.

```sh
npm install @impz/client
```

`@opentelemetry/api` is an optional peer. Install it too when your project type-checks its
dependencies (no `skipLibCheck`), because oRPC's type declarations name it.

## Connect

```ts
import { createImpClient } from '@impz/client';

const imp = createImpClient({
  url: 'http://localhost:7070',
  token: process.env.IMP_TOKEN,
});
```

- `url` is impd's API. A path prefix is kept, so impd can sit behind a proxy at `/impd/`.
- `token` is the bearer token from `<IMP_DATA_DIR>/token`. It controls every imp on the host, so
  keep it on a server. In a browser app, leave `token` out and use a proxy that adds it.
- `fetch` swaps the transport, for example to call an in-process app in tests.

## Imps, checkpoints and forks

Every procedure of impd's API is on the client, with its input and output types.

```ts
const dev = await imp.imps.create({ name: 'dev', memoryMib: 2048 });

const checkpoint = await imp.checkpoints.create({ name: 'dev', label: 'clean' });

// a new imp from the checkpoint's disk
await imp.imps.fork({ source: 'dev', name: 'dev-2', checkpoint: checkpoint.id });

await imp.imps.sleep({ name: 'dev' });
```

`imp.requireAwake(name)` makes one wake call, plus the retries you ask for below. It wakes a
sleeping imp, boots a stopped one and returns a running one as it is. impd refuses an imp in the
`error` state with `INVALID_STATE`, because a wake would restart it; pass `{ restartError: true }`
to restart it anyway. While impd stops, calls fail with `SERVICE_UNAVAILABLE`, and while it
restarts, `fetch` cannot connect; pass `{ retryUnavailable: { attempts, delayMs } }` to wait for it
to come back. `RAM_BUDGET_EXCEEDED` is never retried.

`watchEvents(imp, { onEvent })` follows `events.stream`: every imp first, then each change. Pass
`name` to follow one imp, and `reconnect: { delayMs }` to open a fresh stream whenever one ends,
until impd refuses the call or `signal` aborts. A reconnect resumes after the last event the watch
read, across impd restarts. While impd still holds the events since then, `onEvent` misses none of
them. When impd no longer holds them, `onEvent` gets `Reset` and then every imp again. On a resumed
stream, the watch also reads impd's `Position` events, which move its cursor past the events of imps
the token may not see. It passes none of them on. The watch also skips an event kind it does not
know, which a newer impd may send. `onOpen` runs as each stream opens, with the cursor it opens at.
A stream with no cursor, such as the first, starts with every imp, so code outside the watch may
have missed what changed before it opened.

`openForwardTunnel` relays one connection to a port in the imp over `/tunnel`, and
`openReverseForward` listens in the imp and relays each client back. `openToolExec` runs an agent
tool such as `tar` over `/exec` with acked stdin and stdout. Each takes a `connect` that opens the
WebSocket, and `resolveImpdWebSocketUrl` gives the URL for an impd endpoint.

`imp.createImage(name, context, options)` builds an image from a Docker build context in a builder
imp, and `CreateImageOptions` types its options.

`readWithoutIdleLimit(input, init)` calls `fetch` with Bun's idle limit lifted, for a call that may
stay silent for more than 360 s. `NoIdleLimitInit` is the type of its `init`: `RequestInit` plus
Bun's `decompress` option.

## Run commands

`imp.run` runs a command to its exit and collects its output. Without `stdin`, stdin closes at once.

```ts
const result = await imp.run('dev', ['sh', '-c', 'uname -a; cat'], { stdin: 'hi\n' });

console.log(result.code, new TextDecoder().decode(result.stdout));
```

`imp.openExec` streams the output instead, `imp.openConsole` opens a login shell with a tty, and a
named session outlives the socket, so you can attach to it again and resume where you left off.

## Errors, features and versions

A failed call throws an `ORPCError` with impd's `code` and typed `data`; `safe` and `isDefinedError`
narrow it. A call to a procedure that an older impd lacks throws an `UnknownProcedureError` instead.
An older impd drops an input field it does not know, so call `requireFeatures` first to check that
impd has the features a call needs. Call `imp.checkServer()` to check whether impd speaks this
client's API.

## Documentation

The [client guide](https://github.com/zgeoff/impz/blob/main/docs/guides/client.md) covers streaming,
consoles, sessions and resume, every error code, the features table and the version check.
