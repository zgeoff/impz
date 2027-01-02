---
name: project-code-style
description:
  "imp's domain verbs, each with its one meaning and an example from the code, and the rule for a
  method name that a library interface sets. Load it beside code-style before you write, review or
  rename TypeScript in this repo."
metadata:
  kind: rule-set
---

# imp code style

## Departures

- Keep a method name that a library interface sets, such as `saveTokens`, even where the
  `code-style` skill's "Function names" section gives another verb or a suffix, because the library
  calls the method by that name.
- Keep the name `on` in a stand-in for Node's process or stdin, because the code under test calls
  the EventEmitter method `on`.

## The function-verb lint rule

- List each name that a library interface sets, `on` included, in the `exemptNames` option of
  `zgeoff/function-verb` in [`.oxlintrc.json`](../../../.oxlintrc.json), and write the interface's
  name in a comment above it.

## Domain verbs

Use these verbs for jobs that code-style's verb table has no verb for. Keep each verb to the one
meaning in the table.

| Verb                    | Use it for a function that                                                         | Example                                                                                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allocate`              | reserves a numbered resource from a pool, such as a slot or an address             | [`allocateSlot`](../../../services/daemon/src/core/create/allocate-slot.ts)                                                                                                                                             |
| `list`                  | returns every record of one kind, filtered to the records the caller has access to | [`listCallerImps`](../../../services/daemon/src/services/access/list-caller-imps.ts)                                                                                                                                    |
| `sleep`, `wake`, `hold` | moves an imp to sleep, wakes it, or keeps it awake while work runs                 | [`sleepImp`](../../../services/daemon/src/core/life/create-imp-commands.ts), [`wakeImp`](../../../services/daemon/src/core/life/create-imp-commands.ts), [`holdImp`](../../../testing/e2e-harness/src/wait-for-exec.ts) |
| `grow`                  | enlarges a disk, a filesystem or a guest's memory                                  | [`growDiskFile`](../../../services/daemon/src/vm/storage/grow-disk-file.ts), [`growFilesystem`](../../../services/daemon/src/vm/storage/grow-filesystem.ts)                                                             |
| `shrink`                | gives a guest's memory back to the host; a disk never shrinks                      | [`shrinkGuest`](../../../services/daemon/src/core/host-memory/elastic/shrink-guest.ts)                                                                                                                                  |
| `watch`                 | reads impd's event stream, calls back on each event, and reconnects after a drop   | [`watchEvents`](../../../adapters/client/src/events/watch-events.ts)                                                                                                                                                    |
| `wire`                  | passes the real dependencies to a service's `create…` function                     | [`wireHttpsService`](../../../services/daemon/src/features/https/wire-https-service.ts), [`createHttpsService`](../../../services/daemon/src/features/https/https-service.ts)                                           |

- Give a `watch` function an `AbortSignal` that ends it.
- Put a service's logic in its `create…` function, which takes each dependency as an argument, so a
  test calls `create…` with stand-ins. Keep the `wire…` function to construction only.
