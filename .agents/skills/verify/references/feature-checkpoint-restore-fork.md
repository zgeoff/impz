# checkpoint-restore-fork

Check that an MCP client can checkpoint an imp, restore the imp to the checkpoint, fork the
checkpoint into a second imp, and fork the running imp with its memory, that an operator can fork
with `impz fork` and `impz fork --memory`, and that an operator can pin the checkpoint, see in
`impz explain` that it outlives the imp, and release it after the imp is destroyed. Run this journey
on the `local-kvm` target. Before it, run `bun verify use --target local-kvm`, `bun verify up` and
`bun verify doctor`. Only `local-kvm` boots the guest VM that `imp_write_file` and `imp_read_file`
need.

`bun verify mcp call` signs in as an MCP client that impd lets touch only imps named `wv-mcp-*`.
impd answers any other imp name with `NOT_FOUND`, as for an imp that does not exist. When a step
fails, skip to the `imp_destroy` calls and the `impz rm` lines, so the next run starts with none of
the imps. When the journey got past the pin, finish with `checkpoints kept` and
`unpin-kept-checkpoint` too, so no pinned checkpoint stays. Ignore `isError: true` from a destroy of
an imp that never got made.

## Journey

```bash
bun verify use --feature checkpoint-restore-fork
bun verify mcp call imp_create --args '{"name":"wv-mcp-cp","image":"tiny"}'
bun verify mcp call imp_write_file --args '{"name":"wv-mcp-cp","path":"/root/note","content":"before"}'
bun verify mcp call imp_checkpoint --args '{"name":"wv-mcp-cp","label":"first"}'
bun verify mcp call imp_write_file --args '{"name":"wv-mcp-cp","path":"/root/note","content":"after"}'
bun verify mcp call imp_restore --args '{"name":"wv-mcp-cp","checkpoint":"first"}'
bun verify mcp call imp_read_file --args '{"name":"wv-mcp-cp","path":"/root/note"}'
bun verify mcp call imp_fork --args '{"source":"wv-mcp-cp","name":"wv-mcp-fork","checkpoint":"first"}'
bun verify mcp call imp_read_file --args '{"name":"wv-mcp-fork","path":"/root/note"}'
bun verify mcp call imp_destroy --args '{"name":"wv-mcp-fork"}'
bun verify mcp call imp_fork --args '{"source":"wv-mcp-cp","name":"wv-mcp-live","memory":true}'
bun verify mcp call imp_exec --args '{"name":"wv-mcp-live","argv":["cat","/root/note"]}'
bun verify mcp call imp_destroy --args '{"name":"wv-mcp-live"}'
bun verify terminal start shell
bun verify terminal type --text 'impz fork wv-mcp-cp wv-mcp-cli --from first'
bun verify terminal press enter
bun verify terminal type --text 'impz fork --memory wv-mcp-cp wv-mcp-cli-live'
bun verify terminal press enter
bun verify terminal type --text 'impz exec wv-mcp-cli-live -- true'
bun verify terminal press enter
bun verify terminal type --text 'impz explain wv-mcp-cli-live'
bun verify terminal press enter
bun verify terminal wait --regex '^last boot +restored from a memory fork, with a new identity'
bun verify terminal type --text 'impz rm wv-mcp-cli'
bun verify terminal press enter
bun verify terminal type --text 'impz rm wv-mcp-cli-live'
bun verify terminal press enter
bun verify terminal type --text 'impz checkpoint pin wv-mcp-cp first'
bun verify terminal press enter
bun verify terminal type --text 'impz explain wv-mcp-cp'
bun verify terminal press enter
bun verify terminal wait --regex '^destroying +deletes the disk; keeps cp-'
bun verify terminal stop
bun verify mcp call imp_destroy --args '{"name":"wv-mcp-cp"}'
bun verify imps list
bun verify checkpoints kept
bun verify action unpin-kept-checkpoint --checkpoint cp-ID
bun verify checkpoints kept
```

In `unpin-kept-checkpoint`, write the id that the first `checkpoints kept` listed in place of
`cp-ID`.

The `shell` terminal program is a bash shell whose `impz` is this checkout's CLI, signed in to the
run's impd with the root token, so it may pin the checkpoint of an imp that the MCP client made.

## End state

Each `mcp call` prints an envelope whose `data.isError` says whether the tool failed, and whose
`data.content[0].text` holds the tool's JSON result.

- Each `mcp call` returns `data.isError: false`.
- The result of `imp_checkpoint` holds `"label": "first"`.
- The result of the `imp_read_file` on `wv-mcp-cp` holds `"content": "before"`: the restore undid
  the second write.
- The result of `imp_fork` names the imp `wv-mcp-fork`.
- The result of the `imp_read_file` on `wv-mcp-fork` holds `"content": "before"`.
- The result of `imp_fork` with `memory` names the imp `wv-mcp-live`, and the `imp_exec` on it
  prints `before`: the memory fork wakes with the source's disk and a new identity.
- The `terminal wait` for `impz explain wv-mcp-cli-live` passes: the CLI's memory fork names its
  restore.
- The `terminal wait` passes: `impz explain wv-mcp-cp` says that destroying the imp keeps the pinned
  checkpoint.
- `imps list` holds none of the `wv-mcp-*` imps.
- The first `checkpoints kept` holds one checkpoint, with `pinned: true`.
- `unpin-kept-checkpoint` returns `data.existed: true`.
- The last `checkpoints kept` holds no checkpoint.
