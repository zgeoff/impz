# Back up and restore imps

Keep a restic repository off the impz host so you can recover if the host is lost. Disconnect the
old host from the repository before you connect a replacement. Keep your connector secret values
separately so you can put them back during recovery. See the
[backup architecture](../architecture/storage/backups.md) for what impd captures.

## Set up and check a backup

1. Choose storage off the host. If you use S3, create the bucket before the first backup. impd
   initializes a missing restic repository on the first backup run.
2. Set `IMP_BACKUP_REPOSITORY`, `IMP_BACKUP_PASSWORD_FILE` and the credentials for your storage
   provider. Keep the password file owned by root with mode `0600`. Keep a copy off the host so you
   can open the repository if you lose the host. Anyone with the password and read access can read
   the backups. See [backup settings](./configuration.md#backups) for the environment variables and
   schedule.
3. Set `IMP_BACKUP_DATABASE=true` if you want whole-host recovery to bring back named tokens, their
   SSH keys and connector secret definitions. The copy includes token hashes and can include
   metadata for imps created with `impz new --no-backup`. Use `--no-backup` when an imp's disk and
   checkpoints must stay out of the repository. Its forks inherit the exclusion, and impd refuses to
   make a template from it.
4. If you manage retention from another machine, set `IMP_BACKUP_FORGET=false` so only that machine
   handles retention. For S3, you can restrict the host's key to deleting objects under the
   repository's `locks/` prefix. Run retention with a separate key that can delete backup data.
5. Apply the settings by restarting impd. Run `impz backup run` and check that it backed up the imps
   you need. A run can succeed with imps missing. If an imp was busy, retry once the work on it
   ends. Run `impz backup check` to verify a sample of the repository.

## Restore a whole host

1. If the old impd is still running, stop it before the replacement connects to the repository. If
   you need the old host running, remove its backup settings and restart it before you connect the
   replacement. Two hosts with the same hostname can clear each other's active restic locks.
2. [Install impz](./install.md) on a fresh host. Configure the existing repository with its password
   and storage credentials. Set `IMP_BACKUP_FORGET=false` during recovery to keep scheduled
   retention from removing your restore point. Start impd and connect with the replacement host's
   root token. Use `impz backup ls` to pick a point from before the cutover. The replacement can
   write its own backup before you restore.
3. If the backup has no database copy, add the [connector secrets](./connectors.md) before you
   restore. Use the same secret names as on the old host so impd can restore the grants. If the
   backup includes a database copy, wait until after the restore to fill in the values. Adding a
   secret early gives it a new generation. Restored tokens that could grant the original secret
   cannot grant the new one.
4. Run `impz backup restore --all --at <utc-time>` with the time of the point you selected. If the
   destination already has imps, add `--merge` only when you mean to keep them alongside the
   restored imps. Resolve name or host-label clashes before you retry. Review the output for
   excluded imps and grants that impd skipped. If the restore fails, check which imps and access
   records came back before you retry. The restore can write some records before a later step fails.
5. If the backup included a database copy, check the destination's tokens against your current
   access list. A named token you deleted after the backup can work again. Revoke each such token
   with `impz token rm <name>`, even if the restore failed after importing tokens.
6. For each restored secret, supply its value with `impz secret add <name> --replace`, using the
   original kind and rules. Keep the same [binding](./connectors.md#rotate-or-rebind) so existing
   grants and token permissions still work. A restore can bring back grants you revoked after the
   backup. Review the [restored grants](./connectors.md#restores) and revoke those grants again
   before starting workloads.
7. Run `impz start <name>` for each imp you need. Each imp boots from disk, including one that was
   asleep at backup time. Sign in again from any [MCP client that used OAuth](./mcp.md). If impd
   managed retention before the cutover, turn it back on at the replacement.

## Restore one imp

1. Add any missing connector secrets before restoring. Use the names from the source host so impd
   can restore the grants.
2. Run `impz backup restore web` to bring back the latest copy of `web`. To keep the current imp
   alongside it, restore under a free name, for example
   `impz backup restore web --as web-recovered`. Review any grants that impd skipped before you
   start the restored imp.
3. Run `impz start web`, or use the name you gave the restored imp.
