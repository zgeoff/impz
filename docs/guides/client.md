# Run commands and recover session output

Run a command in an imp from your terminal or from TypeScript. Use a named session when you want to
leave a process running and come back to it. Turn on host logging when you start a session if you
need its output after the session ends or the imp cold boots. The examples use an existing imp named
`kiln`.

## Connect to the host

- For the CLI, sign in to your impd with `impz login <impd_url>` and enter your token when prompted.
  Run `impz list` to check that you can see the imp. If you use several hosts, select one with
  `impz hosts use <host>` or pass `--host <host>` for a single command. Run `impz --help` to find
  other commands. Most commands print [JSON](#json-output). Add `--human` to read a table or a
  sentence instead.
- For TypeScript, install `@impz/client` and create the client named `imp` as shown in the
  [package README](../../adapters/client/README.md). Call `await imp.checkServer()` to verify the
  connection and check API compatibility. If `compatible` is false, use a matching client release.
  If impd returns HTTP 401, check the host and token. Use `readErrorStatus(error)` to read the
  status from a client error.

Use `project/name` to select an imp in a project. If your script has the imp's ID, use the ID to
keep referring to the same imp after a rename.

### Features

If your code talks to servers of different versions, call `requireFeatures` with the feature flag
before you send a newer field. A version check can pass while a feature is missing. Impd 9 and later
reject unknown RPC input fields with `BAD_REQUEST`. Older releases can silently drop them.

If another caller can replace an imp under the same name, check for `destroyIdCheck` before sending
a destroy request with both the name and the ID. A server without the check can delete the
replacement. With the feature, impd returns `CONFLICT` with `data.reason: 'id_changed'` if the ID
differs.

```ts
import { requireFeatures } from '@impz/client';

await requireFeatures(imp, { destroyIdCheck: 'destroy the imp without checking its ID' });
```

Handle `MissingFeatureError` before you send the request. Apply the same check before sending
`project` or `labels` (`projects`), or before asking for a memory fork (`memoryForks`).

A server also answers `false` for `memoryForks` while `IMP_MEMORY_FORKS` is `false` on its host. Set
it to `true` there, because upgrading impd doesn't turn it on. A server with the feature still
refuses a memory fork when its guests run without a jail or a network namespace of their own.

## Run a command from the CLI

1. Run `impz exec kiln -- uname -a`. Read stdout for the command's output and stderr for its errors.
   Add `-t` when the program needs a terminal. With a terminal, Ctrl-C goes to the program as a
   keystroke.
2. Check the exit status. On a normal remote exit, impz returns the program's code, or `128 + n` if
   signal `n` ended it. Check stderr for CLI diagnostics, since the program can return the same
   numbers.

| Status | What happened                                                           |
| ------ | ----------------------------------------------------------------------- |
| `1`    | Impd could not meet an exec requirement, and the program never started. |
| `2`    | The command line was invalid.                                           |
| `127`  | The program could not start.                                            |
| `141`  | The local output pipe closed.                                           |
| `254`  | Another terminal took over the session.                                 |
| `255`  | Impz could not run or stay connected to the command.                    |

These statuses also hold for `console` and `sessions attach`. All three share stderr with the
program they run, so impz writes its own messages there as text that starts with `impz:`. A wrong
command line, or an impd that can't log the session you asked for with `--log`, fails before the
program starts, with the statuses and the JSON error of [any other command](#json-output).

### JSON output

A command prints its answer as one line of JSON on stdout, and `{}` when it has nothing to report.
`events` and `services logs` print one JSON object per line as each one arrives. These commands
print no JSON answer: `exec`, `console`, `sessions attach`, `sessions read-log`, `cp`, `proxy`,
`mcp` and `completion`.

Rely on field names and types only for the commands in the
[CLI output schema](../../apps/cli/json-output-schema.json), such as `impz info`. They stay the same
within a major release. Expect all required fields, and ignore extra fields from newer servers.
Other output can change in any release.

When a command fails, read the last line of stderr as JSON. Any lines before it are notices, which
start with `impz:`. With `--human`, the last line is text that starts with `impz:` as well.

```json
{ "error": { "kind": "refused", "code": "NOT_FOUND", "message": "imp kiln not found" } }
```

Use the exit status, or `kind`, to decide what to do next. Check `code` when you handle one refusal
apart from the others. Only a refusal has a `code`, and some add details in `error.data`.

| Status | `kind`        | What to do                                                         |
| ------ | ------------- | ------------------------------------------------------------------ |
| `0`    |               | Read the answer from stdout.                                       |
| `1`    | `refused`     | Read the reason and fix it before you send the call again.         |
| `2`    | `usage`       | Fix the command line, or the file you sent, such as a Dockerfile.  |
| `3`    | `unavailable` | Check that you can reach impd. Before a retry, read the next part. |
| `4`    | `bug`         | Report it. Impz or impd failed in a way neither expected.          |

After status `3` on a command that changes something, check whether impd made the change before you
send it again: the connection can drop after impd has started the work. If impz names an
`operations wait` command on stderr, run that instead of a second `create`.

These commands can print an answer on stdout and still fail. Read both streams.

- `impz list --all` exits with status `3` when a host doesn't answer. It prints the imps of the
  hosts that did, and names the others under `errors`.
- `impz create --public` exits with status `1` when it made the imp but could not expose it. It
  prints the imp. Fix the cause and run `impz expose`.
- `impz secrets refresh` exits with status `1` when the secret still isn't ready, and prints it.
- `impz bench` exits with status `1` when a scenario took no sample or a result misses the limit you
  set, and prints the report.

## Stream a command

1. For short output you can hold in memory, use `imp.run` to get stdout, stderr and the exit result
   together. For a command that produces output as it runs, use `imp.openExec`.
2. Start reading both streams together, or cancel the stream you plan to discard. If either stream
   holds more unread bytes than `maxUnreadBytes` allows, the client closes the connection and `exit`
   rejects with `OUTPUT_OVERFLOW`.
3. Wait for `exit` along with the stream readers. The client resolves `exit` even when the command
   exits with a nonzero code. If a signal ends the command, read `signal` because `code` is null. If
   the command fails to start or the connection fails, `exit` rejects.

In Node, wait for each local write before reading the next chunk. Close the handle to stop an
unnamed command or to detach from a named session.

```ts
import { pipeline } from 'node:stream/promises';

const handle = await imp.openExec('kiln', [
  'sh',
  '-c',
  'printf "ready\\n"; printf "checking\\n" >&2',
]);

try {
  const [result] = await Promise.all([
    handle.exit,
    pipeline(handle.stdout, process.stdout, { end: false }),
    pipeline(handle.stderr, process.stderr, { end: false }),
  ]);
  process.exitCode = result.code ?? 1;
} finally {
  handle.close();
}
```

## Named sessions

### Leave a terminal and come back

1. If you need a host log,
   [enable logging when you start the session](#keep-and-read-a-session-log). Otherwise, run
   `impz console kiln --session build` to start a shell or join the running session named `build`.
   On a terminal, `impz console kiln` uses `main` by default. If stdin is a pipe, pass `--session`
   explicitly to keep the shell after a disconnect.
2. Press Ctrl-] to detach and leave the shell running. The CLI exits with status 0. You can also
   leave the shell running by closing the terminal.
3. Run `impz sessions list kiln` to find the session without waking the imp. Run
   `impz sessions attach kiln build` to see recent output and continue live. When you attach from a
   new terminal, you take over from any attached terminal. If the CLI loses its connection after
   attaching, it retries for up to 60 seconds. Press Ctrl-C while it retries to stop waiting with
   status 130. After a takeover, the displaced CLI exits with status 254.
4. Exit the shell when you are done, or run `impz sessions kill kiln build` to end it from another
   terminal.

### Resuming a session

1. Pass `session: 'build'` to `imp.openConsole` or to `imp.openExec` with `tty: true`. For an
   interactive terminal, send input with `write` and pass changes in terminal size to `resize`.
2. Read `started.output` before counting bytes. If `continuity` is `offsets`, save
   `executionGeneration` and count the bytes you have processed from `output.offset`, excluding the
   first `output.prelude` bytes. Save the offset of the next byte you need. On exit or detach, impd
   reports the offset after the last byte it sent, which may be ahead of your saved offset. Close
   the handle when you want to detach.
3. Reattach with the saved generation and offset. To reattach only while the imp is awake, use
   `wake: false`. In that mode, expect `handle.started` to reject with `InvalidStateError` if the
   imp needs to wake or boot. Check `sessionOffsets` with `requireFeatures` before sending
   `resumeFrom`.

   ```ts
   const handle = await imp.openAttach('kiln', 'build', {
     resumeFrom: { executionGeneration, offset },
     wake: false,
   });
   const { output } = await handle.started;
   ```

4. Before appending bytes, check `output.resume.kind` if present. On `exact`, continue from your
   saved offset. If you requested an earlier offset in the same generation, skip bytes you have
   processed. On `gap`, record the missing range and check the host log for those bytes. If you are
   rendering a terminal and cannot fill the gap, close the handle and attach without `resumeFrom` to
   get the terminal replay. On `generation_changed`, track a new run from `firstOffset`. With
   `continuity: 'none'`, use ordinary replay and skip byte-offset recovery.

If `exit` rejects with `DETACHED` and `data.reason` is `taken_over`, leave the other client
attached. After `lost` or `slow`, you can try to reattach. If you get `InvalidResumeError`, check
the saved offset against the end in `error.data.end`. If `NO_SESSION` follows a cold boot or an
exit, look for the old generation in the host logs. See
[output after reconnect](../architecture/guests/sessions.md#output-after-reconnect).

### Keep and read a session log

1. If the output can contain secrets you want to keep off the host log, leave logging off.
   Otherwise, start a new session with `impz console kiln --session build --log`. Choose a fresh
   session name if `build` is running without a log. From TypeScript, check `sessionLog` with
   `requireFeatures`, then add `log: true` to the named session options. Before you rely on the log,
   check that the log list includes the session's generation. You may have no host log if the guest
   agent is older or you've reached the quota for live logs.
2. Run `impz sessions logs kiln build` and choose the generation for the run you want. With read
   access, you can list log metadata. You need exec access to read or delete logs. You can list,
   read and delete logs while the imp sleeps or after it stops.
3. Run `impz sessions read-log kiln build <generation> --from 0` to read the retained bytes to
   stdout. If you leave out the generation, impz picks the newest log for that session and prints
   its generation to stderr. Check stderr for missing ranges before using the output as a complete
   transcript.
4. When you no longer need the retained output, run
   `impz sessions remove-log kiln build <generation>` to delete that generation's log. From
   TypeScript, call `imp.sessions.removeLog` with the imp name, session name and generation. If you
   delete a live log, you stop recording output and the shell stays running.

From TypeScript, get the generation with `imp.sessions.logs({ name: 'kiln', session: 'build' })`.
Pass the chosen `executionGeneration` to each read. Supply `saveBytes` to store each page of
retained bytes. The loop reports gaps separately.

```ts
let from = 0;
for (;;) {
  const { offset, gap, data } = await imp.sessions.readLog({
    name: 'kiln',
    session: 'build',
    executionGeneration,
    from,
  });
  if (gap) console.error('Missing byte range', gap.from, gap.to);
  if (data.size === 0) break;
  await saveBytes(new Uint8Array(await data.arrayBuffer()));
  from = offset + data.size;
}
```

When you get an empty page, you have reached the current end of the log. If your offset is past the
end, impd returns `INVALID_RESUME`. If the log for the generation has expired or been deleted, impd
returns `NOT_FOUND`. Check `complete` on an ended log before treating it as the full output. If
`stopped` is `disk_full` or `imp_limit`, expect the capture to end before the session does.

Check the host log for bytes missing from live replay, including bytes from before a cold boot. Save
the output elsewhere if you need it after log retention expires or the imp moves to another host.
Check what can leave gaps in [host logs](../architecture/guests/sessions.md#host-logs).

## Wake an imp

Call `await imp.requireAwake('kiln')` when you need a running imp before a follow-up call. If impd
is restarting, or the host may still be making room, pass `retryUnavailable: { attempts, delayMs }`
to retry a connection failure or `SERVICE_UNAVAILABLE`. If the host rejects the wake request for
lack of RAM, handle `RAM_BUDGET_EXCEEDED` before trying again. If the imp is in the error state,
pass `restartError: true` only if you want to restart it.

## Watch events

To keep your view of an imp current across disconnects, use `watchEvents` with an `onEvent` handler
and `reconnect: { delayMs }`. Begin with the snapshot and apply later changes. On `Reset`, discard
the old view and rebuild it from the next snapshot. To resume from a saved cursor, see
[follow and resume events](./operations.md#follow-and-resume-events).
