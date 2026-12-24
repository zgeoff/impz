# imp-lifecycle

An operator makes an imp from an image, lists it, puts it to sleep, wakes it, stops and starts it,
and destroys it. An imp can sit in a project with labels, and every change shows in `impz events`.

## Sub-features

- create: `impz create <name> --image <image>` makes the imp and prints it, `running`.
- list: `impz list` shows each imp with its state, RAM, disk, IP and URL. `impz info` shows the
  host's totals.
- sleep and wake: `impz sleep` and `impz wake` move the imp between `sleeping` and `running`. The
  `sleep-imp-by-id` action sleeps it by its ID, the path a client that holds only the ID takes.
- stop and start: `impz stop` shuts the imp down, and `impz start` boots it cold.
- projects and labels: `impz create --project <p> --label k=v`, or `impz update` on an existing imp.
  An imp in a project is `project/name` in every command, and its URL's host label is
  `name--project`.
- events: `impz events` prints one JSON line per change, each with its kind and reason, such as an
  `ImpChanged` to `sleeping` with reason `slept`. `bun verify up` runs it for the whole run.
- destroy: `impz remove` removes the imp, and it leaves `impz list`.
- unknown fields: impd refuses a call with a field its procedure doesn't define, and names the
  field.

## How a user reaches it

- The CLI, `impz`, in the `shell` terminal program.
- impd's API, which the actions and `imps list` call with the root token.

## How to drive it

Drive the CLI in `shell`, and read the events with `imp-events`:

```wringer
bun verify terminal start shell
bun verify terminal type --text 'impz create wv-life --image tiny --project wv-shop --label tier=web --human'
bun verify terminal press enter
bun verify terminal wait --regex 'wv-shop/wv-life +running'
bun verify imps get --name wv-shop/wv-life
bun verify imp-events --name wv-life
```

- Type `impz sleep`, `impz wake`, `impz stop` and `impz start` the same way, and read `impz list` or
  `imps list` before and after each one.
- For the API path, run `bun verify action create-imp --name wv-life2`, then
  `bun verify action sleep-imp-by-id --name wv-life2`.
- Type `impz update wv-shop/wv-life --label tier=api`, and see the new label in `imps get`. Type
  `impz info`, and see the host's count of imps.
- Run `bun verify action try-unknown-field`, and see the refusal code and the field it names.
- End with `impz remove` on each imp you made, and read `imp-events` for its removal.

## Gotchas

- `imp-events` names an imp by its name alone, with no project, so it mixes the events of two imps
  that share a name. Give each imp a name no other imp on the run holds.
- Each `--label` on `impz update` replaces every label the imp has.
