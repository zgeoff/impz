# moves-and-backups

An operator moves an imp to another host, with its disk and checkpoints, and with its memory when it
sleeps. impd also backs imps up off the host with restic, and restores them.

## Sub-features

- move: `impz move <name> <host>` moves the imp to another saved host as one set, with its
  checkpoints; `--stop` makes a cold move. Can't be driven: a run starts one host, and a move needs
  two that trust each other. Drive the refusal of a move to a host this one does not trust, on an
  imp with checkpoints, and see them still listed after it.
- explain a move: `impz explain <name>` shows a `move` line while a move holds the imp, and after
  its last move aborted: on the source with the ticket, its phase, the outcome and the target, and
  on the target with the source and the ticket. Can't be driven: it needs a move, and a run starts
  one host. Drive the other side: `impz explain` of an imp that no move ever held prints no `move`
  line.
- trust between hosts: a move needs it. Drive it in [host-trust](feature-host-trust.md).
- backup: `impz backups run`, `list`, `restore` and `check`. Can't be driven: neither launch target
  sets `IMP_BACKUP_REPOSITORY`, so backups are off. Drive the refusal of `impz backups list`.

## How a user reaches it

- The CLI, in the `shell` terminal program.
- The API, through the `try-move-set` action.

## How to drive it

```wringer
bun verify terminal start shell
bun verify terminal type --text 'impz backups list --human'
bun verify terminal press enter
bun verify terminal screen
```

- See impd refuse, because backups are off.
- Make `wv-move` with `create-imp`, type `impz checkpoints create wv-move cp1` in `shell`, and run
  `bun verify action try-move-set --name wv-move`. See `data.moveSets` true, `data.refused`
  `PRECONDITION_FAILED` with a `data.message` that names `wv-untrusted-host` as not trusted,
  `wv-move` still `running` in `imps list`, and `cp1` still listed by
  `impz checkpoints list wv-move`. End with `destroy-imp`.
- Make `wv-explain` with `create-imp`, type `impz explain wv-explain --human` in `shell`, and see
  its name and state with no `move` line. End with `destroy-imp`.
- Name the move between hosts, the `move` line of `impz explain` and the backup in `--not-reached`.

## Gotchas

- The e2e suites under `services/daemon/e2e/` cover moves and backups between real hosts.
