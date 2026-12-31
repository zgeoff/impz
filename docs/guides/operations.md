# Operate an impz host

Before stopping the host, sleep the imps whose memory you need to keep. After the host comes back,
run `impz info --human` to check the host and `impz list --human` to see which imps will boot cold.
Follow [Install impz](./install.md) to set up the host with systemd and Podman.

## Restart the host

1. To restart only impd, run `podman exec imp-host pkill -HUP -x impd`. The entrypoint starts impd
   again and impd adopts the running VMs. Reconnect clients whose sessions ended.
2. To restart the container, first run `impz sleep <name>` for each awake imp whose memory you need.
   Resolve sleep errors before proceeding. Run `systemctl restart imp-host`. During shutdown, impd
   tries to sleep the remaining awake imps before the shutdown deadline. If an imp's VM is gone and
   impd could not save its memory, the imp boots from disk.
3. Run `impz list` after the restart. Check that the imps you slept are still sleeping and that any
   VMs left running after a daemon restart were adopted. See
   [restart and adoption](../architecture/guests/lifecycle.md#restart-and-adoption) for crash
   recovery.

For a dev instance, use `scripts/dev/dev.sh restart` to restart impd or `scripts/dev/dev.sh reboot`
to replace the container.

## Upgrade

1. Check that the CLI and other clients support the target release before switching the host. Run
   the host commands as root.
2. On the host, pull the target image and extract its deployment files into an empty directory. Keep
   the extracted files beside the upgrade script. If you pin the host image, set `IMP_HOST_IMAGE` in
   `/etc/imp/imp-host.env` to the intended image before running the script. Keep unit overrides in a
   systemd drop-in so the upgrade can replace the base unit.

   <!-- x-release-please-start-version -->

   ```sh
   podman pull ghcr.io/zgeoff/imp-host:9.0.0-rc.16
   podman run --rm ghcr.io/zgeoff/imp-host:9.0.0-rc.16 tar -cf - -C /usr/local/share/imp deploy | tar -xf -
   bash deploy/upgrade.sh
   ```

   <!-- x-release-please-end -->

3. Wait for the script to report readiness and list the imps. If the script names an open move or
   other unfinished work, settle each one as its line says and run the script again. Nothing on the
   host has changed. If listing or sleeping an imp fails, the host stays on the old image. Check
   which imps slept before the error. Resolve the error and retry. The script also stops when it
   cannot copy the database. To upgrade without a copy, set `IMP_SKIP_DB_COPY=1` when you run it. If
   the upgraded host fails to start or become ready, read `journalctl -u imp-host` and
   `podman logs imp-host`. Save the rollback commands and database copy path that the script prints.
   Delete the copy from the host's `db-copies` directory once you no longer need to roll back. If
   the host is running the target image under Podman, the script updates the deployment files
   without a restart.
4. After an upgrade to a new major version, install the
   [CLI of the host's release](./install.md#connect-from-the-cli).
5. Check the boot status in `impz info --human` and the notes in `impz list --human` before waking
   imps. A cold boot loses the processes and temporary files that lived in memory. To load a new
   guest kernel or agent into an outdated imp, use `impz stop <name>` followed by
   `impz start <name>`. See [sleep and wake](../architecture/guests/lifecycle.md#sleep-and-wake).

### From Docker to Podman

If you still run the host under Docker, the upgrade switches it to Podman. If the script reports
other containers on Docker's `imp-host` network, move them off that network before retrying. Keep
Docker and the old image until you verify the upgraded host. Once you no longer need to roll back to
Docker, remove the old image with `docker image rm <old-image-id>`. Remove Docker itself only if
nothing else on the host needs it.

### Roll back

1. Before starting an older image that requires a Tailscale key at startup, supply one if bootstrap
   cleared the spent key. See [the Tailscale key](./install.md#the-tailscale-key).
2. Use the commands printed by `deploy/upgrade.sh`. On a Podman host, run the printed `podman tag`
   command to restore the previous image under the tag the unit uses. After a Docker migration, use
   the printed steps to restore the old units and image tag. If you need to return to a Docker image
   and lack the saved units, use that release’s `deploy/bootstrap.sh` on a host with Docker. Stop
   the Podman service first. If the Podman host used IPv6, remove its `imp-host` network before
   bootstrapping.
3. Check readiness and run `impz list`. If impd refuses the database that the newer release
   migrated, run the command that `deploy/upgrade.sh` printed to put the database copy back, or
   start a compatible impd again. Putting the copy back also rolls back access records and the
   changes to imps since the upgrade, so follow the checks in [Restore SQLite](#restore-sqlite).

## Database copy and restore

1. With a host-wide `manage` token, run `impz system copy-database before-upgrade`. Copy through
   impd while it is running. A filesystem copy of a live SQLite database and its journal files can
   be inconsistent.
2. Check that the command reports `integrity: ok`. Store the reported file off the host. It contains
   token hashes and access records. Follow [Back up and restore imps](./backups.md) to protect the
   guest disks too. A scheduled run can omit excluded and busy imps, so verify that the restore
   point covers the ones you need. See
   [gaps in a backup](../architecture/storage/backups.md#gaps-in-a-backup).

### Restore SQLite

Restore the SQLite copy to roll back metadata and access records. Keep separate copies of guest
disks and secret values because the SQLite copy contains neither. Work as root on the host. In these
steps, `<copy>` is the path that `impz system copy-database` reported, or a file on the host that
you saved the copy to.

Use an unmodified copy from this host. Keep the database and its receipts together. If the copy
predates the handover history, use the exact file that `upgrade.sh` saved from 9.0.0-rc.15 less than
seven days ago. Keep the newer release image on the host until the restore finishes. Without
`sqlite3` on the host, the script uses the image ID recorded during the upgrade. The checks catch
accidental replacement of the database. They rely on the host's records. If someone may have changed
both the database and the receipts, or if you lost either, reconcile ownership offline before you
recover any imps.

1. Check the copy's integrity and choose an impd version that can open its schema. Sleep the awake
   imps whose memory you need. Prevent other operators or automation from starting the service
   during the restore.
2. In the directory where you extracted the deployment files for [the upgrade](#upgrade), run
   `bash deploy/restore-db.sh <copy>`. The script stops `imp-host`, saves the current database in a
   new `db/before-restore-<time>` directory under impd's `/var/lib/imp`, puts the copy in the
   database's place and starts `imp-host`. If another host took ownership of an imp in the copy or
   the script cannot verify ownership, it leaves the current database in place and `imp-host`
   stopped. Keep every possible owner from starting the affected imps. Reconcile ownership offline
   before you start one copy of each imp.
3. Check `journalctl -u imp-host`. If impd refuses the schema, switch to the version that wrote the
   copy or a newer compatible version. To undo a restore, first select an impd version that can open
   the saved database. Run the script again with the `imp.sqlite` in the directory it printed.
4. Before resuming workloads, check tokens, their SSH keys, `impz hosts list-trusted`, and connector
   grants. Revoke access that the copy brought back and recreate access you still need. Check
   [secret value files](./connectors.md#value-files) for values set aside at startup. Re-add
   required secrets and use `impz secrets add <name> --replace` for a restored secret whose value is
   missing. Review [storage cleanup](#storage-cleanup) before deleting disks the restored database
   cannot see.

If you restored an imp's database row but its disk is missing, you cannot start the imp. If you need
the imp, recover it from a [guest backup](./backups.md#restore-one-imp).

If `impz backups list` reports a failed check, run `impz backups check --subset 100%` before relying
on that repository. Review any reported damage before using the repository for recovery.

## Storage cleanup

1. Run `impz system gc --dry-run` to see what impd would remove and which orphans it would keep.
   After a database restore, an orphan can be the disk of an imp you created after taking the copy.
   An entry of kind `secrets` that impd keeps can hold the only copy of a value.
2. Run `impz system gc --orphans --dry-run` to preview removing orphans. To include secret files in
   the preview, add `--secret-files`. See
   [reclaiming storage](../architecture/storage/artifacts.md#reclaiming-storage) for what impd can
   reclaim.
3. Recover anything you need before repeating the command without `--dry-run`. Removing orphans or
   kept secret files is permanent.

## Limit CPU and check resource use

1. Run `impz update box --cpu-limit 1.5 --cpu-weight 200` for an existing imp, or pass those flags
   to `impz create`. The limit caps CPU time at one and a half cores. The weight sets the imp's
   relative share when imps compete. impd applies the change immediately to a running imp and on
   wake to a sleeping imp.
2. Run `impz info --human`. If you see `limits OFF`, the host can record CPU settings without
   applying them. Check `podman logs imp-host` for `setup-cgroups` errors. Fix the private cgroup v2
   namespace or writable CPU controller delegation, then restart the container and check again.
   Without working cgroups, jailed imps cannot launch. See
   [host cgroups](../architecture/isolation.md#host-cgroups).
3. Run `impz top --human` during sustained load. Read CPU use over the latest sample as a percentage
   of one core. For example, `150%` means one and a half cores. If `THROTTLED` rises between
   samples, the CPU quota limited the VM during that interval. A high total with no increase
   reflects earlier throttling.
4. When comparing readings, check `resources.sample.since` in `impz top`. Throttled time in
   milliseconds and guest network traffic in bytes accumulate from the latest boot, wake or
   adoption. Compare differences within that interval. The wake count and cumulative awake time
   survive impd restarts.

If an imp stops with `its memory limit killed firecracker`, check its host memory limit and the
Firecracker log before restarting it. See [host cgroups](../architecture/isolation.md#host-cgroups).

## The RAM budget

1. Run `impz info --human` for host usage and `impz top --human` for per-imp usage. For
   `RAM_BUDGET_EXCEEDED`, sleep an imp you can take out of service or raise `IMP_RAM_BUDGET_MIB` in
   the [host settings](./install.md#change-host-settings). If you can discard an imp's memory, stop
   the imp to free RAM.
2. For `DISK_FULL`, free space on the data volume before retrying. A boot or wake can fail if impd
   cannot write a snapshot for an imp it needs to sleep. Use the
   [storage cleanup preview](#storage-cleanup) to check what you can reclaim.

## Follow and resume events

1. Run `impz events box` while reproducing a problem. Read one JSON object per line. Expect the
   current state first, then changes for that imp. On reconnect, the CLI starts with a fresh
   snapshot.
2. Apply imp records by ID to handle repeats. Save `seq` and `logId` after applying each log event
   or receiving `Position`. Avoid resuming from a snapshot row because you can skip the rest of the
   snapshot.
3. To replay events, reconnect to `client.events.stream` with
   `{ after: last.seq, logId: last.logId }`. If you have no cursor, or the stream sends `Reset`,
   call `client.events.snapshot`, clear the old view and rebuild it from the snapshot's `imps`. Then
   open the stream with the snapshot's `position`. See
   [cursors and snapshots](../architecture/state/events.md#cursors-and-snapshots).

## Find who made a change

1. Run `impz audit --kind api` on the host connection you want to investigate. Narrow it with
   `impz audit box --kind api` for a live imp. Plain `impz audit` shows broker requests made with
   credentials.
2. Match the procedure, caller, imp and outcome to the time of the change. Use the API log for
   mutating calls and the opening of exec, console, attach, SSH and forwarding sessions. Some
   procedures log refusals only. impd omits the request body and can log a short detail, such as the
   resolved digest of a registry image. Use an unfiltered query with sufficient access when checking
   calls on a removed imp or when its name has been reused. When you query a live imp by name, impd
   filters by its ID.
3. Save the rows you need for an investigation. impd keeps the latest 10,000 API rows across the
   host. impd can keep rows after you remove the imp and drops older rows as newer ones fill the
   log.

## Check exported telemetry

1. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to your collector in `/etc/imp/imp-host.env` and restart the
   container. Check the collector for metrics and traces over OTLP HTTP with protobuf. If either is
   missing, check that impd can reach the collector.
2. Read `imp.cpu.usage` in cores across the host and `imp.cpu.utilization` in percent of one core
   per sampled imp. Read increases in `imp.cpu.throttled` in seconds and `imp.network.io` in bytes
   by guest direction. Use `impz top --human` to check an individual imp's resource use because impd
   exports these metrics without imp names.
3. Use `imp.awake.time` for aggregate sampled running time. Use `awakeMs` in the API for an
   individual imp's recorded awake time. When checking free space, compare host storage readings
   with `imp.disk.used`, which reports reclaimable bytes from the last usage pass.
4. Compare `imp.ram.used` with `imp.ram.budget` in MiB to investigate memory pressure. Use
   `imp.host.reboot_needed` to detect a host that needs
   [kernel oops recovery](#recover-from-a-kernel-oops).
5. Use `imp.lifecycle.duration` in milliseconds to find slow lifecycle operations. Open the matching
   boot, wake, sleep or restore trace for the imp name and step timings. If `imp.events.dropped`
   increases, check the daemon log for events rejected by validation and resync any stale client
   view.

## A broken container

1. If `impz exec` fails while the VM is still running, check the daemon log with
   `podman logs imp-host`. With a host-wide `manage` token, inspect the workload cgroup and user
   disk through the guest agent.

   ```sh
   impz exec --agent box -- cat /sys/fs/cgroup/user/cgroup.events
   impz exec --agent box -- ls -A /user
   impz exec --agent box -- dmesg
   ```

2. If you need a shell, run `impz exec --agent -t box -- sh`. You have root outside the workload
   container. Keep inspection read-only. A path under `/user` can follow a workload symlink into the
   agent's filesystem. See
   [the workload container](../architecture/guests/boot.md#workload-container).
3. If the workload container is down or you get `AGENT_OUTDATED`, use `impz stop box` and
   `impz start box` once you can discard the guest’s memory. The imp boots from disk with the
   current agent. If the workload still cannot start, recover its data before restoring a good
   [backup](./backups.md#restore-one-imp). When the agent itself is silent, check the host log for
   watchdog reports and restart results. A watchdog snapshot is a best-effort diagnostic copy.

## Recover from a kernel oops

1. If impd reports that it blocked an imp from using its disk after a kernel oops, save the host's
   kernel log before rebooting. Run `journalctl -k -b > oops.log` as root, or use `dmesg > oops.log`
   if the kernel log is unavailable in journald.
2. Sleep the other awake imps whose memory you need. Run `systemctl stop imp-host` and wait for it
   to stop before rebooting the machine. A reboot discards the memory of any VM still running.
3. After reboot, check `curl -fsS http://127.0.0.1:7070/health` for `"ready":true` and check for a
   kernel oops warning. If the service did not start on boot, run `systemctl start imp-host`.
4. Run `impz start <name>` for each imp that impd blocked from using its disk after the oops. Expect
   a cold boot from disk. If a new oops appears, capture the new boot's kernel log and repeat the
   recovery.
