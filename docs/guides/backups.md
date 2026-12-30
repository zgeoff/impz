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
   can open the repository if you lose the host. Anyone who can read the repository can decrypt its
   backups with the password.
3. Set `IMP_BACKUP_DATABASE=true` if you want whole-host recovery to bring back named tokens, their
   SSH keys and connector secret definitions. The database copy includes token hashes and can
   include metadata for imps created with `impz create --no-backup`. Use `--no-backup` when an imp's
   disk and checkpoints must stay out of the repository. Forks of that imp inherit the exclusion,
   and impd refuses to make a template from that imp.
4. If you manage retention from another machine, set `IMP_BACKUP_FORGET=false` so only that machine
   handles retention. For S3, you can restrict the host's key to deleting objects under the
   repository's `locks/` prefix. Run retention with a separate key that can delete backup data.
5. Restart impd to apply the settings. Run `impz backups run` and check that impd backed up the imps
   you need. A run can succeed with imps missing. If an imp was busy, retry once the work on it
   ends. Run `impz backups check` to verify a sample of the repository.

If retention fails after an upload, the snapshot stays available and the run exits successfully. The
next backup runs on its normal schedule. Check the daemon log for the retention error, especially if
your CLI version omits the warning.

## Restore a whole host

1. If the old impd is still running, stop it before the replacement connects to the repository. If
   you need the old host running, remove its backup settings and restart it before you connect the
   replacement. Two hosts with the same hostname can clear each other's active restic locks.
2. [Install impz](./install.md) on a fresh host. Configure the existing repository with its password
   and storage credentials. Set `IMP_BACKUP_FORGET=false` during recovery to keep scheduled
   retention from removing your restore point. Start impd and connect with the replacement host's
   root token. Use `impz backups list` to pick a point from before the cutover. The replacement impd
   can write its own backup before you restore. Use an impd release that is at least as new as the
   one that wrote the point, because an older release can refuse it. If you rolled back impd and it
   refuses the point, upgrade it again or pick a point from before the upgrade.
3. If the backup has no database copy, add the [connector secrets](./connectors.md) before you
   restore. Use the same secret names as on the old host so impd can restore the grants. If the
   backup includes a database copy, wait until after the restore to fill in the values. If you add a
   secret before the restore, impd assigns the secret a new generation. Restored tokens that could
   grant the original secret cannot grant the new one.
4. Run `impz backups restore --all --at <utc-time>` with the time of your chosen restore point. If
   the destination already has imps, add `--merge` to keep them as they are and restore the others.
   In the output, check which imps impd restored, left as they were, excluded or could not restore.
   For an imp that the backup's run skipped, such as a busy one, run
   `impz backups restore <name> --at <utc-time>` to use an older backup that has it. Check the
   grants that impd skipped, and the CPU limits that it lowered to the new host's core count. No
   restored imp is on the internet. For each imp that the output says was public and that you want
   public again, [expose it](./https.md) with the `--auth` and `--user` options it had. The backup
   holds no public credential, so give its clients any that the command prints.
5. If impd restarts during the restore, or some imps or images were not restored, fix the causes in
   the output and run the same command again. impd restores only what is missing, and doesn't change
   the imps already back. You can start an imp whose image was not restored, because it runs from
   its own disk. If a different imp has the name of a missing one, restore the missing imp with
   `impz backups restore <name> --at <utc-time> --as <new-name>`, then run the `--all` command
   again. impd deletes no old backup until the restore is finished. To give up on an imp that can't
   come back, run `impz backups run`, then `impz backups restore --all --merge --at <utc-time>` with
   the current time.
6. If the backup included a database copy, check the destination's tokens against your current
   access list. A named token you deleted after the backup can work again. Revoke each such token
   with `impz tokens remove <name>`, even if the restore failed after importing tokens.
7. For each restored secret, supply its value with `impz secrets add <name> --replace`, using the
   original kind and rules. Keep the same [binding](./connectors.md#rotate-or-rebind) so existing
   grants and token permissions still work. impd can restore grants you revoked after the backup.
   Review the [restored grants](./connectors.md#restores) and revoke those grants again before
   starting workloads.
8. Run `impz start <name>` for each imp you need. Each imp boots from disk, even if it was asleep at
   backup time. If you used OAuth, [register your clients and enroll a passkey](./mcp.md#sign-in) on
   the replacement host to sign in again. If impd managed retention, turn it back on.

## Restore one imp

1. Add any missing connector secrets before restoring. Use the names from the source host so impd
   can restore the grants.
2. Run `impz backups restore web` to bring back the latest copy of `web`. To keep the current imp,
   restore the backup under an unused name, for example
   `impz backups restore web --as web-recovered`. Review any grants that impd skipped before you
   start the restored imp. If the output says that the imp was public, [expose it](./https.md) with
   the `--auth` and `--user` options it had, and give its clients any credential that the command
   prints.
3. Run `impz start web`, or use the name you gave the restored imp.
