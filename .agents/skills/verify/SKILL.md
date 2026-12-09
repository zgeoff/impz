---
name: verify
description:
  'Uses impd the way an operator, a CLI user and an MCP client would with `bun verify`, and records
  the verdict that says what you checked. Load it before you check a change to impd, the CLI, the
  MCP route or the VM stack in the running app, drive a feature, or put the verdicts in a PR.'
metadata:
  wringer-template: 'sha256:59f6e4e13a21'
  wringer-command: bun verify
---

# Verify impz

Use `bun verify` to start the app, drive what your change touches the way a user would, and record a
verdict of what you checked. Publish the report to the PR, and hand back its link and each feature
you could not check.

## Key rules

- [Check a change](#check-a-change): drive what your change touches, `done`, then publish.
- [What counts as proof](#what-counts-as-proof): the user's path, with trigger and end state.
- [Drive this app](#drive-this-app): this repo's conventions and baseline.
- [Write a map](#write-a-map): four sections, and one line for each sub-feature.
- [Keep the map true](#keep-the-map-true): fix a wrong map in the same PR, assert no exact output,
  and follow the item you created.
- [Targets](#targets): a launch target, unless your task names another.
- [Commands](#commands): `--help` before you guess a flag.

## References

- [Features](references/features.md): to find the feature your change touches, by area.
- [When it goes wrong](references/when-it-goes-wrong.md): when a command fails, a feature misbehaves
  or `done` warns, and what to write in a verdict.
- [Exit codes](references/exit-codes.md): what to do for a failed command's `error.code`.
- [The envelope](references/envelope.md): to read a command's output, or print it in one line.
- [Edit the skill](references/edit-the-skill.md): before you edit this skill, a map or the registry.

## Check a change

A feature file is a map, with no steps to run in order. Decide what your change needs checked, and
drive that. When anything goes wrong, read [When it goes wrong](references/when-it-goes-wrong.md).

1. In [Features](references/features.md), find each feature your change touches or your task names,
   and read its map.
2. Start the target your task names, or the first launch target in [Targets](#targets). Run
   `bun verify doctor`. Expect: `data.passed: true`.
3. Take one feature at a time. Run `bun verify use --feature <feature>`, then drive each path your
   change can affect with the map's "How to drive it", and open each file in `evidence`.
4. Before the next feature, run
   `bun verify done --checked '<what you did, and what you then saw, in 1,000 characters or fewer>'`.
   Expect: `ok: true`, and no `warnings`.
5. Run `bun verify report --human`. Expect: a tick for each feature. Stop the run with `down`, or
   with `detach` for an attached app, so the run's processes free their memory before the push's git
   hook. Push, open the PR, and run `bun verify publish`. Expect: `ok: true`. Publish again after
   each later commit.

## What counts as proof

Keep these rules in every check. A verdict is your claim that you kept them.

- Drive the path a user takes. Use a query command only to read the state of what you drove, before
  and after it.
- Run `use --feature` before you drive a feature, so its commands count towards its verdict.
- Run `doctor` before you drive: a check of a stale app proves nothing.
- Cover each way in, and the success, cancel, error, empty and reload paths the change can affect.
- Check an effect beyond the page, such as a stored row, a log line or a response.
- Show the trigger and the end state together, in `--checked` and its evidence.
- Count a stub or a fake only where the real outside system would stand, never in place of the app's
  own code, storage or path under test.
- When a path can't be reached, name it in `done` with what blocks it, and drive the closest path
  that can.

## Drive this app

These hold for every feature, so keep them here and out of each map.

<!-- repo: conventions -->

- `bun verify up` on `local` starts impd on stand-in VMs, with the image `tiny` and no imps. A
  stand-in boots no guest: create, sleep, wake, stop, start, checkpoints, forks, projects and
  templates work, and anything that runs in the guest fails, such as `impz exec` or a file tool.
  Drive each feature whose summary says "on a real VM" on `local-kvm`.
- Drive the CLI as a user types it, in the terminal program `shell`: a bash shell with the prompt
  `$ `, whose `impz` is this checkout's CLI, signed in to the run's impd with its root token. Start
  it with `bun verify terminal start shell`, then `terminal type` a line, `terminal press enter` and
  `terminal wait` for what the user sees next. `terminal wait` matches one screen row at a time.
- `terminal press` returns once it sends the key, before the command ends. Before the next command,
  wait for its output, or for the next prompt with `terminal wait --regex '^\$ *$'`. Start the line
  with `clear; `, so the wait can't match what an earlier command left on the screen.
- Start `shell` once per run, and reuse it from map to map. When a map starts `shell` and
  `terminal list` shows it runs already, skip that line: with two sessions running, `terminal type`
  refuses until you pass `--session`.
- The terminal keeps its screen as evidence, so run nothing in `shell` that prints a secret, such as
  `impz token new`. The `try-token-grants` action makes and deletes a token for you.
- On a launch target, `mcp call` signs in as the run's service client, which reaches only imps named
  `wv-mcp-*`. `imps list`, `imps get` and the actions act as an operator with the root token.
- Name each imp you make `wv-<name>`, or `wv-mcp-<name>` to reach it over MCP. Imps stay for the
  whole run, so destroy each one before `done`. `destroy-imp` succeeds on an imp already gone, so
  run it first to clear one an earlier check left.
- `mcp call` returns `ok: true` when the tool fails too. Read `data.isError`, and the reason in
  `data.content`. To print one field of a long answer, add `--get`, such as
  `--get structuredContent.imps`: the command then prints that value alone, with no envelope.
- Leave `--expect-data` off every command. It fails on a mismatch and hides what impd did.

<!-- /repo -->

## Write a map

Write each map in this shape, and keep it about this short:

```markdown
# <feature>

<What the feature does for a user, in a sentence or two.>

## Sub-features

- <name>: <what exists, as a user sees it>
- <name>: <what exists>. Can't be driven: <what blocks it>.

## How a user reaches it

- <each way in, such as a page and the button to press>

## How to drive it

<The commands that drive it, in a `wringer` block, and what each one is for.>

## Gotchas

- <what misleads an agent that drives this feature>
```

## Keep the map true

- When a map disagrees with the app, or your change adds or changes behaviour, fix the map in the
  same pull request.
- Keep a map at the level of behaviour, and short enough to drive without reading the source. Split
  a file when one of its sections needs its own preconditions.
- When a feature needs another feature's setup, such as connecting an account, link that feature's
  map instead of copying its steps.
- Name what exists and what a user sees. Never assert an exact output, such as an exit code, a
  payload or a message's full text. Never use a command flag that fails on a mismatch, such as
  `--count`. Nothing checks a value in a map, so a map that asserts one is a test nobody runs. Put
  that check in the repo's tests.
- To show a write happened, find the item your check created, and show its state before and after
  the trigger. Never compare a count with a baseline, because another check's write changes the
  count too.
- Mark each path the repo's commands can't drive with what blocks it, so the next agent names that
  path in `--not-reached` and drives the closest one.

## Targets

`up` starts a launch target's app from your worktree, and `down` stops it. `attach` connects to an
app that runs elsewhere and never holds your edits, and `detach` leaves it running. `use --target`
picks the target for later commands.

<!-- repo: targets -->

| Target      | Start with                                                | Access     | Notes                                                                                                    |
| ----------- | --------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------- |
| `local`     | `bun verify use --target local`, then `bun verify up`     | read-write | Stand-in VMs; starts in seconds.                                                                         |
| `local-kvm` | `bun verify use --target local-kvm`, then `bun verify up` | read-write | Real VMs in Docker; needs KVM, a kernel and the host image, as [Real VMs](references/local-kvm.md) says. |
| `prod`      | [On prod](references/prod.md)                             | read-only  | The deployed impd, over MCP alone. Record no verdict there.                                              |

A run serves one target, so run `bun verify down` before you switch. `use --target` is saved in this
worktree, so `up` starts the target used last: run `bun verify status` before `up`, and pick the
target you need.

<!-- /repo -->

## Commands

Run `bun verify --help` for the commands, each marked `[read]` or `[write]`, and
`bun verify <command> --help` for a command's flags. A read-only target refuses each `[write]`
command but `publish`.

<!-- repo: commands -->

- `imp-events --name <imp>` lists the events of the imp that `impz events` printed since
  `use --feature`. impd can send the removal just after `destroy-imp` answers, so read again when
  the last event is missing.
- `try-token-grants` and `try-host-trust` each drive a whole operator path through the API and
  return what each step answered, so the token's secret and the peer's key never reach a screen.
- `action exec-imp` runs one `sh -c` line in an imp on `local-kvm`, and wakes it.
- `checkpoints kept` lists the checkpoints a pin keeps after their imp is gone. Release one with
  `action unpin-kept-checkpoint --checkpoint <id>`, so no pin outlives your check.
- `publish` uploads the evidence with a token. Check that `CLOUD_FILES_URL` and
  `CLOUD_FILES_TOKEN_REF` are set, and report a blocker when one is not. Then run
  `(CLOUD_FILES_TOKEN="$(op read "$CLOUD_FILES_TOKEN_REF")" && export CLOUD_FILES_TOKEN && bun verify publish)`.

<!-- /repo -->

<!-- repo: registry -->

Declare the targets, actions, commands, doctor checks and features in the registry,
[create-verify-registry.ts](../../../scripts/verify/create-verify-registry.ts). CI runs
`bun verify lint` on each PR, through `verify:lint` in [ci.yml](../../../.github/ci.yml).

<!-- /repo -->

**Reply:** the PR link that `bun verify publish` returned in `data.pr.url`, and each feature you
could not check, with the command that failed and its `error.code`, or what its map says and what
you saw.
