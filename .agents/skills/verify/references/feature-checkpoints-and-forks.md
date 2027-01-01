# checkpoints-and-forks

A user saves an imp's disk as a checkpoint, rolls the imp back to it, and forks new imps from it or
from the running imp with its memory. A pinned checkpoint outlives its imp until an operator
releases it. On a real VM: the file tools that show a restore need a guest.

## Sub-features

- Save a checkpoint with `impz checkpoints create <imp> <label>` or `imp_checkpoint` over MCP. List
  checkpoints with `impz checkpoints list <imp>`.
- Restore the disk to the checkpoint with `impz checkpoints restore <imp> <label>` or `imp_restore`.
  Processes started since then are gone.
- To make an independent imp from the checkpoint's disk, run
  `impz fork <source> <name> --from <label>` or call `imp_fork` with `checkpoint`.
- To copy a running imp with its memory, run `impz fork --memory <source> <name>` or call `imp_fork`
  with `mode` set to `memory`. The fork runs the source's processes, and takes its own name as its
  hostname.
- pin: `impz checkpoints pin <imp> <label>` keeps the checkpoint through the imp's destroy, which
  `impz explain` says. `checkpoints kept` lists it after, and `unpin-kept-checkpoint` releases it.

## How a user reaches it

- The CLI, in the `shell` terminal program on `local-kvm`.
- An MCP client, on imps named `wv-mcp-*`.

## How to drive it

```wringer
bun verify mcp call imp_create --args '{"name":"wv-mcp-cp","image":"tiny"}'
bun verify mcp call imp_write --args '{"imp":"wv-mcp-cp","path":"/root/note","content":"before"}'
bun verify mcp call imp_checkpoint --args '{"imp":"wv-mcp-cp","label":"first"}'
bun verify mcp call imp_write --args '{"imp":"wv-mcp-cp","path":"/root/note","content":"after"}'
bun verify mcp call imp_restore --args '{"imp":"wv-mcp-cp","checkpoint":"first"}'
bun verify mcp call imp_read --args '{"imp":"wv-mcp-cp","path":"/root/note"}'
```

- Fork from the checkpoint with `imp_fork` and
  `--args '{"source":"wv-mcp-cp","name":"wv-mcp-fork","checkpoint":"first"}'`. Make a memory fork
  with `{"source":"wv-mcp-cp","name":"wv-mcp-mem","mode":"memory"}`. Read the file in each fork, and
  see `before`.
- In `shell`, the CLI does the same: `impz checkpoints create <imp> <label>`,
  `impz checkpoints list <imp>`, `impz checkpoints restore <imp> <label>` and
  `impz fork <source> <name> --from <label>`.
- In `shell`, type `impz exec wv-mcp-cp -- sh -c 'echo live > /dev/shm/note'`, then
  `impz fork --memory wv-mcp-cp wv-mcp-live` and `impz exec wv-mcp-live -- cat /dev/shm/note`. See
  `live`: `/dev/shm` is in memory, so a fork of the disk alone has no such file.
- Pin `first` with `impz checkpoints pin wv-mcp-cp first`, and see `impz explain wv-mcp-cp --human`
  say a destroy keeps it. Then destroy `wv-mcp-cp`, and see the checkpoint in `checkpoints kept`.
  Release it with `bun verify action unpin-kept-checkpoint --checkpoint <id>`, with the ID that
  lists.
- End with `imp_destroy` on each fork, so no `wv-mcp-*` imp and no pin is left.

## Gotchas

- `impz fork --memory` leaves the fork asleep, and its first wake restores it from the source's
  memory.
- An MCP client may not pin. Pin in `shell`, which acts with the root token.
- `checkpoints kept` lists every kept checkpoint on the run. Find yours by the imp ID it came from.
