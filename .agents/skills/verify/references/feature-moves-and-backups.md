# moves-and-backups

An operator moves an imp to another host, with its disk and checkpoints, and with its memory when it
sleeps. impd also backs imps up off the host with restic, and restores them.

## Sub-features

- move: `impz move <name> <host>` moves the imp to another saved host; `--stop` makes a cold move.
  Can't be driven: a run starts one host, and a move needs two that trust each other.
- move over a set: a move goes as one set, with the imp's checkpoints, only when both hosts have
  `IMP_MOVE_SETS` on. A run leaves it off, so drive the refusal alone, on an imp with checkpoints,
  and see them still listed after it.
- explain a move: `impz explain <name>` shows a `move` line while a move over a set holds the imp,
  and after its last move over a set aborted: on the source with the ticket, its phase, the outcome
  and the target, and on the target with the source and the ticket. Can't be driven: it needs a
  move, and a run starts one host. Drive the other side: `impz explain` of an imp that no move ever
  held prints no `move` line.
- trust between hosts: a move needs it. Drive it in [host-trust](feature-host-trust.md).
- backup: `impz backup run`, `ls`, `restore` and `check`. Can't be driven: neither launch target
  sets `IMP_BACKUP_REPOSITORY`, so backups are off.

## How a user reaches it

- The CLI, in the `shell` terminal program.
- The API, through the `try-move-set` action.

## How to drive it

```wringer
bun verify terminal start shell
bun verify terminal type --text 'impz backup ls'
bun verify terminal press enter
bun verify terminal screen
```

- See impd refuse, because backups are off.
- Make `wv-move` with `create-imp`, type `impz checkpoint wv-move cp1` in `shell`, and run
  `bun verify action try-move-set --name wv-move`. See `data.moveSets` false and `data.refused`
  `PRECONDITION_FAILED`, `wv-move` still `running` in `imps list`, and `cp1` still listed by
  `impz checkpoints wv-move`. End with `destroy-imp`.
- Make `wv-explain` with `create-imp`, type `impz explain wv-explain` in `shell`, and see its name,
  state and last boot with no `move` line. End with `destroy-imp`.
- Name the move between hosts, the `move` line of `impz explain` and the backup in `--not-reached`.

## Gotchas

- The e2e suites under `packages/daemon/e2e/` cover moves and backups between real hosts.
