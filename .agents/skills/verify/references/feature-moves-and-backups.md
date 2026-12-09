# moves-and-backups

An operator moves an imp to another host, with its disk and checkpoints, and with its memory when it
sleeps. impd also backs imps up off the host with restic, and restores them.

## Sub-features

- move: `impz move <name> <host>` moves the imp to another saved host; `--stop` makes a cold move.
  Can't be driven: a run starts one host, and a move needs two that trust each other.
- trust between hosts: a move needs it. Drive it in [host-trust](feature-host-trust.md).
- backup: `impz backup run`, `ls`, `restore` and `check`. Can't be driven: neither launch target
  sets `IMP_BACKUP_REPOSITORY`, so backups are off.

## How a user reaches it

- The CLI, in the `shell` terminal program.

## How to drive it

```wringer
bun verify terminal start shell
bun verify terminal type --text 'impz backup ls'
bun verify terminal press enter
bun verify terminal screen
```

- See impd refuse, or list nothing, with backups off. Name the move and the backup in
  `--not-reached`.

## Gotchas

- The e2e suites under `packages/daemon/e2e/` cover moves and backups between real hosts.
