# The TypeScript client

`@impz/client` calls every procedure of impd's API with its input and output types, and adds the
streams that the API serves over WebSockets: exec sessions, consoles, tunnels and forwards. For the
install, the connection and a first call of each export, see the
[package README](../../packages/client/README.md). Past that first call, read on for exec and
console streams, named and resumed sessions, how a session ends, the errors, destroying by id, the
features an older impd lacks, and the version check. Start your code with the
[version check](#versions) and a [feature check](#features) for each newer field it sends, then
write the calls as the sections below show.

## Stream a command

`imp.openExec` streams a command's output, where `imp.run` collects it. `stdout` and `stderr` are
`ReadableStream`s that end with the session. `write` takes a string or bytes and waits while the
socket's buffer is full, so a writer in a loop keeps to the network's pace. It sends a large write
in frames of at most 1 MiB: impd closes a socket that sends one frame over 16 MiB.

Read or cancel both streams. Output nobody reads waits in memory, and past 8 MiB on one stream
(`maxUnreadBytes`) the session ends with `OUTPUT_OVERFLOW`. Cancelling both streams closes the
socket, as do `close()` and the `signal` option's abort. Without a `session`, that ends the session
and stops the command; with a [named session](#named-sessions), it detaches and the command runs on.

```ts
const tail = await imp.openExec('dev', ['tail', '-f', '/var/log/app.log']);

void tail.stderr.cancel();

try {
  for await (const chunk of tail.stdout) {
    if (process.stdout.write(chunk) === false) {
      break;
    }
  }
} finally {
  tail.close();
}
```

`imp.openConsole` opens a login shell with a tty, the shell of the image's user, as `impz console`
does. With [xterm.js](https://xtermjs.org):

```ts
const shell = await imp.openConsole('dev', { cols: term.cols, rows: term.rows });

term.onData(async (data) => {
  try {
    await shell.write(data);
  } catch {
    // the shell closed
  }
});
term.onResize((size) => shell.resize(size.cols, size.rows));

const reader = shell.stdout.getReader();

for (let read = await reader.read(); !read.done; read = await reader.read()) {
  term.write(read.value);
}
```

With a tty, `sendSignal('SIGINT')` and `sendSignal('SIGQUIT')` send ^C and ^\ as keys, so they reach
the foreground job; other signals, and every signal without a tty, go to the process. A write after
the session ended rejects with the error that ended it, such as `CONNECTION_CLOSED` or `RESTARTING`,
or with `CLOSED` after an exit or a `close`. `closeStdin` after the session ended does nothing.

The socket authenticates with a single-use exec ticket from `exec.ticket`, so the token never goes
in a URL; a browser behind a proxy that adds the token works the same way.

## Named sessions

With `session: 'main'`, `openConsole` and `openExec` start that session, or attach to it if it runs,
and the shell outlives the handle: `close()` detaches.
`imp.openAttach('dev', 'main', { cols, rows })` attaches to a running session; its `stdout` starts
with a replay of the recent output. `sessions.list` names them without waking the imp. `started`
resolves with `{ pid, session, created, groupKill, output }`. When impd ends the socket while the
session runs on, `exit` rejects with `DETACHED`, and its `data.reason` says why: `taken_over`
(another client attached; one is attached at a time), `slow` (the client fell too far behind) or
`lost` (impd lost the guest, as when the imp slept; attach again).

### Resuming a session

`started.output` gives the data's position in the session's output. With `continuity: 'offsets'` it
has the generation (`executionGeneration`, one run of the process), the `bootId`, `bufferStart` and
`end`, and `offset`, the offset of the first data byte after `prelude` mode bytes;
`{ continuity: 'none' }` means an imp whose agent predates offsets, or an older impd. `exit`
resolves with `offset`, and `DETACHED` has `data.offset`: the offset after the last byte received.
Keep the generation and that offset, and resume from them:

```ts
const tail = await imp.openAttach('dev', 'main', {
  resumeFrom: { executionGeneration, offset },
  wake: false,
});

const started = await tail.started; // started.output
```

`output.resume` says how the resume was met: `exact`; `gap`, whose bytes `[from, to)` are gone (a
terminal should attach again without `resumeFrom`, since the data can start inside an escape
sequence); or `generation_changed`, a new process, whose data starts at `firstOffset`. A resume can
repeat bytes you have: drop those below your high-water mark. `output.coldBoots` lists the imp's
last cold boots, newest first, with a `cause` (`start`, `wake_fallback`, `watchdog`, `restore`,
`recovery`, `unknown`); the first one after your `bootId` ended your generation. `wake: false`
rejects with `InvalidStateError` instead of booting or waking the imp.

A disconnected client cannot recover bytes below `bufferStart`, any byte of a generation that a cold
boot ended, or the output of an exec without `session`. If you need those bytes, keep them as you
receive them. `system.info()` has `features.sessionOffsets` on an impd that carries offsets.

## How a session ends

`exit` resolves with `{ code, signal }`, where `code` is null when a signal ended the command. When
the command did not run to its exit, `exit` rejects with an `ExecError`, whose `data` is impd's
error data. Its `code` comes from impd or from the client. impd's codes include those in
[Errors](#errors), the three below, `PRECONDITION_FAILED` from [Features](#features), `EXEC_FAILED`
when the command cannot start and `INNER_DOWN` when the imp's container is down. The client sets
`UNAUTHORIZED` (also for an exec ticket that expired or was used), `UNREACHABLE`, `RESTARTING`,
`CONNECTION_CLOSED`, `DETACHED`, `BAD_MESSAGE`, `CLOSED`, `OUTPUT_OVERFLOW` and `LOCAL_ERROR`.

Three codes reject as their own subclasses, with typed `data`: `NoSessionError` (`NO_SESSION`:
`{ bootId, coldBoots, previous? }`, or no data from an agent without offsets), `InvalidStateError`
(`INVALID_STATE`: `{ state, allowed, coldBoots? }`) and `InvalidResumeError` (`INVALID_RESUME`:
`{ end, bufferStart }`, a resume past the end). An abort before the command starts, during the
ticket call or the connect, makes that call reject with the abort's reason instead, an `AbortError`
by default. An abort after the start closes the socket, as [Stream a command](#stream-a-command)
says, and `exit` rejects with `CLOSED`.

## Errors

A failed call throws an `ORPCError`, or an `UnknownProcedureError` for a procedure that an older
impd lacks. impd's errors carry a `code` and typed `data`:

| Code                         | When                                                                                                | `data`                                 |
| ---------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `NOT_FOUND`                  | No imp, image, checkpoint or session has that name.                                                 | `{ kind, name }`                       |
| `CONFLICT`                   | The name is taken, or the imp under the name has another id than the `id` passed to `imps.destroy`. | `{ kind, name, reason? }`              |
| `INVALID_STATE`              | The imp's state does not allow the call.                                                            | `{ state, allowed, coldBoots? }`       |
| `RAM_BUDGET_EXCEEDED`        | The host has no room, even after sleeping idle imps.                                                | `{ budgetMib, usedMib, requestedMib }` |
| `CHECKPOINT_BUDGET_EXCEEDED` | The imp holds as many checkpoints, or as many checkpoint bytes, as the host allows.                 | `{ budget, limit, used, requested }`   |
| `SERVICE_UNAVAILABLE`        | impd is stopping.                                                                                   |                                        |
| `FORBIDDEN`                  | An exec ticket was used for another imp.                                                            |                                        |
| `AGENT_OUTDATED`             | The imp's agent has no sessions; stop and start it.                                                 |                                        |

```ts
import { isDefinedError, safe } from '@impz/client';

const [error, created] = await safe(imp.imps.create({ name: 'dev' }));

if (isDefinedError(error) && error.code === 'RAM_BUDGET_EXCEEDED') {
  console.log(`needs ${error.data.requestedMib} MiB`);
}
```

An `ORPCError` holds no HTTP status. Read the status of impd's answer with `readErrorStatus(error)`.
For an error that arrives inside a stream, it returns the status that impd answers for the error's
code. It returns `undefined` for an error with no status, such as a network failure. A 401 means the
token is wrong.

```ts
import { readErrorStatus } from '@impz/client';

if (readErrorStatus(error) === 401) {
  console.error('the token is wrong');
}
```

## Projects and labels

`imps.create` and `imps.fork` take `project` and `labels`. An imp in a project is named
`project/name` in every call that takes an imp's name, and its URL is its host label,
`name--project`. A fork takes its source's project and labels unless you name others. `imps.update`
takes `project`, which `null` clears, and `labels`, which replaces the whole set; a field you leave
out stays. A name in a project is 3 or more characters with no `--`, and impd refuses a name that is
taken in the project, or a host label that another imp holds, with `CONFLICT` and no change. The imp
that `imps.get` returns has `project`, `labels` and `owner` when it has them.

```ts
const created = await imp.imps.create({ name: 'pr-142', project: 'shop', labels: { tier: 'web' } });

await imp.imps.get({ name: 'shop/pr-142' });
await imp.imps.update({ name: created.id, labels: { tier: 'db' } });
```

An older impd drops `project` and `labels` unread, so it creates the imp with no project. Act on an
imp by its id when two projects can hold the same name.

## Destroy an imp by its id

When another caller can destroy an imp and make a new one under its name, destroy by name and id.
Take the id from the imp that `imps.create`, `imps.get` or `imps.list` returned. When the imp under
the name has another id, impd destroys nothing and fails with `CONFLICT` and
`data.reason: 'id_changed'`.

An impd without the `destroyIdCheck` feature drops the `id` unread and destroys whichever imp holds
the name. Check the feature first, as [Features](#features) shows.

```ts
await requireFeatures(imp, { destroyIdCheck: "destroy another caller's imp" });

const created = await imp.imps.create({ name: 'dev' });

const [error] = await safe(imp.imps.destroy({ name: 'dev', id: created.id }));

if (isDefinedError(error) && error.code === 'CONFLICT' && error.data.reason === 'id_changed') {
  console.log('dev is another imp now, so it stays');
}
```

To check [imp identity](./imp-identity.md) tokens in a service, import `@impz/client/identity`.

## Features

An impd before 9.0.0 drops an input field it does not know, and the call succeeds without it. From
9.0.0, impd refuses an input field it does not define with `BAD_REQUEST` that names the field, so
send only the fields your impd defines. Check its features before you send a field that a later impd
added:

| Field                                                                        | Feature             | Since  |
| ---------------------------------------------------------------------------- | ------------------- | ------ |
| `grantable` on `tokens.create`                                               | `grantableTokens`   | 0.27.0 |
| `rebind` on `secrets.add` (`replace`)                                        | `secretRebind`      | 0.27.0 |
| `require` on `openExec`                                                      | `execRequire`       | 0.30.0 |
| `secretFiles`, `removeSecretFiles` on `system.gc`                            | `secretFilesGc`     | 0.31.0 |
| `id` on `imps.destroy`                                                       | `destroyIdCheck`    | 6.10.0 |
| `identity.jwks`, `identity.stageKey`                                         | `secretIdentity`    | 6.12.0 |
| `images.alias`, `images.unalias`                                             | `imageAliases`      | 7.8.0  |
| `generation` on a secret, `staleGrantable` on a token                        | `secretGenerations` | 8.9.0  |
| `generation`, and `filter: null`, on `grants.add`                            | `secretGenerations` | 8.9.0  |
| `generations` on `tokens.update`                                             | `secretGenerations` | 8.9.0  |
| `create` on `images.alias`                                                   | `secretGenerations` | 8.9.0  |
| `grants` on `tokens.create`, and on a token                                  | `tokenGrants`       | 9.0.0  |
| `hosts.readKey`, `list`, `trust` and `untrust`                               | `hostTrust`         | 9.0.0  |
| `from` on `moves.receive` and `reissue`, `peer` on `moves.send` and `resume` | `signedMoves`       | 9.0.0  |
| `project`, `labels` on `imps.create`, `imps.fork`                            | `projects`          | 9.0.0  |
| `project`, `labels` on `imps.update`                                         | `projects`          | 9.0.0  |
| `memory` on `imps.fork`                                                      | `memoryForks`       | 9.0.0  |
| `scope` on `grants.add`, `permissions` on a `github-app` secret              | `grantScopes`       | 9.0.0  |
| `isGrantsKept` on `hosts.trust`                                              | `trustGrants`       | 9.0.0  |

An older impd drops `generation`, `generations` and `create` unread, so a call that sends one
grants, updates or moves without the check. It rejects `filter: null` on `grants.add`. It sends no
`generation` or `staleGrantable`, so read both as possibly missing. Call `requireFeatures` for
`secretGenerations` before you send any of them.

An older impd drops `grants` on `tokens.create` unread, so the call fails for want of a `scope`, and
sends no `grants` on a token. Call `requireFeatures` for `tokenGrants` before you send one, and read
`grants` on a token as possibly missing. A token made with `grants` has a `scope` and `imps` that
summarise them: the highest scope, and the name patterns or `null`. Decide from `grants` when a
token has them, and from `scope` and `imps` otherwise. `isManageOnAll` from `@impz/api` follows that
rule when you ask whether an identity manages every imp.

An older impd has no `hosts` calls, so each fails as an unknown procedure. Call `requireFeatures`
for `hostTrust` before you call one.

An older impd drops `from` and `peer` unread, and moves an imp with no signature on its requests.
Call `requireFeatures` for `signedMoves` before you move an imp, and trust each host on the other
first ([hosts guide](./hosts.md#trusting-a-host)). An impd with `signedMoves` refuses
`moves.receive` without `from`, and `moves.send` without `peer`, with `BAD_REQUEST`.

An older impd drops `project` and `labels` unread, so a create or fork makes an imp outside the
project you named, and an update changes nothing of the two. Call `requireFeatures` for `projects`
before you send either.

An impd from before memory forks drops `memory` on `imps.fork` unread and copies the disk. Every
impd that reads `memory` reports `memoryForks`. Call `requireFeatures` for `memoryForks` before you
send `memory: true`. The flag says the impd reads `memory`, not that the host has memory forks on: a
host with `IMP_MEMORY_FORKS` off still refuses the call.

An older impd drops `scope` on `grants.add` and `permissions` on `secrets.add` unread, and grants
every repo and every permission of the installation. Call `requireFeatures` for `grantScopes` before
you send either. An impd with `grantScopes` refuses a grant of a `github-app` secret without
`scope`, and `grants.details` returns each grant's `scope`, which is `null` only for a secret of
another kind.

An older impd drops `isGrantsKept` on `hosts.trust` unread, so it trusts the host without it, and it
restores no grant of an imp that a host moves to it over an artifact set. Call `requireFeatures` for
`trustGrants` before you send `isGrantsKept`.

`requireFeatures` reads the flags once, from `system.features`, or from `system.info` on an impd
older than it. It throws a `MissingFeatureError` for the first feature missing, with what that impd
would do instead:

```ts
import { requireFeatures } from '@impz/client';

await requireFeatures(imp, { grantableTokens: 'make the token without a grantable list' });
```

Without the `secretRebind` feature, a `replace` that changes the hosts keeps every grant. With it,
the `replace` fails with `CONFLICT` and `data.reason: 'binding_changed'` unless `rebind` is set.

`openExec` and `openExecSession` check `execRequire` themselves when `require` is set. With
`require: ['broker']`, the command starts only once impd set the credential broker's variables and
CA bundle for this boot; otherwise the exec fails with `PRECONDITION_FAILED` and
`data: { reason: 'broker_not_ready', detail }`, and nothing runs. Without the feature, the exec
fails the same way with `reason: 'impd_outdated'` before the client sends the start. See
[requiring the broker](./connectors.md#requiring-the-broker).

## Versions

The client and impd are released together with the same version. `imp.checkServer()` tells whether
impd speaks this client's API: the major version must match, and before 1.0 the minor version too.
Its optional `signal` ends the call, and the check rejects with the signal's reason. `check.info`
holds the `system.info` answer it read, features included.

```ts
const check = await imp.checkServer({ signal: AbortSignal.timeout(5000) });

if (!check.compatible) {
  throw new Error(`impd ${check.serverVersion} does not match client ${check.clientVersion}`);
}
```

## Wake an imp

`imp.requireAwake(name)` makes one wake call, plus the retries you ask for. It wakes a sleeping imp,
boots a stopped one and returns a running one as it is. impd refuses an imp in the `error` state
with `INVALID_STATE`, because a wake would restart it; pass `{ restartError: true }` to restart it
anyway. While impd stops, calls fail with `SERVICE_UNAVAILABLE`, and while it restarts, `fetch`
cannot connect; pass `{ retryUnavailable: { attempts, delayMs } }` to wait for it to come back.
`RAM_BUDGET_EXCEEDED` is never retried. Pass `signal` to stop waiting.

## Watch events

`watchEvents(imp, { onEvent })` follows `events.stream`: every imp the token may see first, then
each change. Pass `name` to follow one imp, and `reconnect: { delayMs }` to open a fresh stream
whenever one ends, until impd refuses the call, `signal` aborts, or `onEvent` or `onOpen` throws.

A reconnect resumes from the watch's cursor, across impd restarts. While impd still holds the events
since then, `onEvent` misses none of them. When impd no longer holds them, or when impd's event log
changed, `onEvent` gets `Reset` and then every imp the token may see again. A snapshot event or an
unknown kind leaves the cursor where it was, so a watch that drops before it has a cursor starts
with a fresh snapshot. On a resumed stream, the watch also reads impd's `Position` events, which
move its cursor past the events of imps the token may not see. It passes none of them on. The watch
also skips an event kind it does not know, which a newer impd may send. `onOpen` runs as each stream
opens, with the cursor it opens at. A stream with no cursor, such as the first, starts with every
imp the token may see, so code outside the watch may have missed what changed before it opened.
`reconnect.shouldRetry` decides whether an error ends the watch; by default a 4xx answer or an
`UnknownProcedureError` ends it.

## Tunnels, forwards and tool exec

`openForwardTunnel` relays one connection to a port in the imp over `/tunnel`, and
`openReverseForward` listens in the imp and relays each client back. `openToolExec` runs an agent
tool such as `tar` over `/exec` with acked stdin and stdout. Each takes a `connect` that opens the
WebSocket, and `resolveImpdWebSocketUrl` gives the URL for an impd endpoint. The only tool is `tar`.

## Calls that stay silent

`readWithoutIdleLimit(input, init)` calls `fetch` with Bun's idle limit lifted, for a call that may
stay silent for more than 360 s. `NoIdleLimitInit` is the type of its `init`: `RequestInit` plus
Bun's `decompress` option.
