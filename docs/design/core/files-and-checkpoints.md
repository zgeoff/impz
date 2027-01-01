# What keeps a saved disk or memory

Saved files are a disk that never changes, with or without the memory that goes with it. An image, a
checkpoint, the memory of a sleeping imp and a backup's copy are all saved files. This page settles
what keeps them, how impd makes them while a guest runs, and what may remove them.

One rule covers every kind: **files stay while somebody holds them.** The core removes files that
nobody holds, and nothing else removes any. So clean-up waits for no other work, and a checkpoint
that is pinned outlives the imp it came from. One that isn't pinned goes with its imp.

```mermaid
flowchart LR
  stage["stage, named for its work"] -->|"rename and commit"| ready["ready"]
  ready -->|"last hold dropped"| removing["removing"]
  removing -->|"files gone"| gone["row deleted"]
  stage -->|"work ended without files"| gone
```

## Making files while a guest runs

A feature captures an imp that it holds. This is a checkpoint:

```ts
const saved = await imps.withImp({ id, by }, (held) =>
  held.capture({
    kind: 'checkpoint',
    hold: { holder: holds.buildHolder(id), label: 'before-upgrade' },
    disk: 'synced',
  }),
);
// { files: { id: 'f-81', diskBytes: 8589934592, memory: null, digest: null, … }, isSynced: true }
```

[Holding an imp](./holding-an-imp.md) owns `CaptureRequest`. This page owns what a capture does.

A capture is the stored work `files.capture`, with a step that stages and a final step that commits.
In the first, the core:

1. Checks that the disk keeps its reserve, and for memory holds room for all that the guest may
   write. It refuses with `DISK_FULL` while the guest is still untouched.
2. For `synced`, wakes a sleeping imp: its memory holds writes that its disk lacks. The capture is
   on record before the wake, so its caller has an operation to watch from the start.
3. Stores an `arriving` row that names the stage and the final folder. A kill between the rename and
   the commit is then found and finished.
4. Freezes the guest's file system, clones the disk to the stage, and thaws the guest, even when the
   freeze or the clone failed. With `hasMemory`, it pauses the VM in place of the freeze, and writes
   both. With `'for-another-imp'` the capture is refused before the pause when no other imp could
   wake with the memory.

The final step commits the stage: the files, their row and the caller's hold appear together. An imp
in `error` whose VM won't die answers `VM_ALIVE`, since that VM may still write.

The caller may then read the copy for hours, without holding the imp. Files are flushed to disk
before their row says `ready`.

| The imp is           | `synced`                                                        | `best-effort`                                 | with `hasMemory`                                   |
| -------------------- | --------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------- |
| running              | freezes; refuses with `FREEZE_LOST` when the freeze ended first | freezes if it can, copies in any case         | pauses for both                                    |
| sleeping             | wakes it and leaves it awake, also for memory                   | copies the disk as it is; `isSynced` is false | `best-effort` gives the memory that it sleeps with |
| stopped, or in error | copies; `VM_ALIVE` while a VM is still named                    | the same                                      | refused                                            |

**Whether the freeze held.** The guest thaws itself 10 s after the freeze, and a thaw after that
succeeds. `thaw` answers `held` when the file system was frozen until that call, and `expired` when
it wasn't. An older agent gives `unknown`. Then the core uses its own clock, read before the freeze
and after the clone, and calls the copy synced only within 9 s.

## Making files from anywhere else

An image, a fetched disk or a restored backup is written by a feature, into a stage:

```ts
await files.createFiles(
  { kind: 'image', hold: { holder, label: 'alpine:3' }, roomBytes: 2 * GiB },
  async (to, growRoom) => {
    await writeImage(to.disk, growRoom);
  },
);
// SavedFiles, or a Refused such as DISK_FULL
```

The types are in [`contract/core/files.ts`](../contract/core/files.ts).

- `id` and `digest` are for a fetch: it keeps the ID, and the core proves the digest.
- `origin` and `wasPending` are for files that came from elsewhere. Pass on what their sender or the
  backup's manifest says: see [whose identity a disk holds](#whose-identity-a-disk-holds).
- With `base` the folder starts as a clone of those files, so unchanged blocks are shared.

- `to.systemDrive` is where to write the drive that the memory's notes name. It is `null` when the
  files bring no memory, and when this host has the drive. `openFiles` gives the path to read it
  from. The core proves its digest, so memory from a host of another release still wakes here.
- `to.receive` takes a whole disk as a stream from another host: see
  [sending files](#sending-files-to-another-host). It is `null` where the disk driver has no such
  form.
- The core stores a row in the state `arriving` before "write" runs. `listFiles` leaves such a row
  out.
- The last transaction runs `also`, writes the hold, moves the files to their final name, and makes
  the row `ready`, in that order. A refusal from `also` therefore moves nothing.
- The files move by rename while impd's one database writer is held, and no bytes are copied.
- XFS and ZFS each carry out a whole rename or none of it. On ZFS, impd mounts the dataset in a
  second command after the rename, so a kill between the two leaves the files under their final name
  and unmounted. A `zfs` command that was running when impd was killed runs to its end.
- When `digest` is given and the bytes differ, the answer is `FILES_DIFFER` and the stage goes.
- When `id` names ready files, the core adds the hold and writes nothing. A `digest` that differs
  from theirs is refused. When a second call brings the same ID at the same time, it waits for the
  first and then does the same.
- When `growRoom` finds no more room, it throws, the stage goes, and the answer is `DISK_FULL`.
- Reserve the larger of 5 GiB and 5% of the disk, unless the operator sets the reserve. A request
  for 0 bytes checks only that the reserve is whole.
- Room is a count in memory, so a caller that resumes after a restart asks again. `readDiskUse`
  gives the free, total and reserved bytes as they are, and the last background measurement of each
  imp's disk, for lists.

## Sending files to another host

A feature sends the disk's data blocks, read through `openFiles`. For a file set with a `base` it
sends the blocks that differ, and writes them over the clone of that base at the other end.

A move sends blocks between ZFS hosts too, because a cut read goes on at the byte it reached, and a
`zfs send` has to start again. Use a native stream only when both drivers share its form. Otherwise
send blocks. If the receiver cannot accept an agreed stream, refuse the transfer.

```ts
const form = files.streams?.form === peer.form ? files.streams : null;
const sent = form === null ? null : await form.open(filesID); // { maxBytes, body }

// On the receiving host, for a native stream in the write of createFiles.
if (to.receive === null) {
  throw new Error('The disk driver cannot receive this stream');
}

await to.receive(body, { maxBytes, diskBytes });
```

- Reserve `maxBytes` for the stream. Refuse a longer stream.
- Take `diskBytes` from the checked metadata, such as the move ticket. A sparse disk can be much
  larger than its stream.
- Check the stream's header before writing. Afterward, require the disk to be exactly `diskBytes`
  long. Leave a whole stage or none.
- The digest of the files is checked as for any other fetch.

## What holds files

| Holder                    | Holds                                                                 | Until                                |
| ------------------------- | --------------------------------------------------------------------- | ------------------------------------ |
| the core, for an imp      | the files its disk can't do without (`ImpStatus.diskNeeds`)           | the next swap, or the imp goes       |
| the core, for an imp      | the memory it sleeps with, and the memory its guest woke from         | the next sleep, stop or swap commits |
| the core, for files       | the `base` that they were cloned from                                 | the child's row goes                 |
| the core, for stored work | the files that the work still reads                                   | the work ends                        |
| a feature                 | whatever its key says, such as a checkpoint, a pin or an image's name | the feature drops it                 |

- Take and drop a hold in the transaction that makes it true. `holdFiles` answers `FILES_MISSING` or
  `FILES_REMOVING` when it comes too late.
- A holder uses each label once. Another hold with the same label on other files answers
  `LABEL_TAKEN`. To move a label, drop it and take it in one transaction.
- A swap records what the new disk needs in the commit that records the disk, so the disk's parent
  is never unheld. ZFS says that a clone needs its parent. XFS never does.
- While files are open through `openFiles`, the core keeps them, even after their last hold is
  dropped.
- A checkpoint is held by the checkpoints feature
  ([`features/checkpoints`](../features/checkpoints.md)), and never by the imp. A pin is a second
  hold with a key of its own, so it stays when the imp and its checkpoints go.

**A hold whose owner died.** A holder is a feature's name and a key. The key names the reason: a
row, such as a ticket or a pin, or a call that is under way, such as a fork. A feature drops the
hold once the reason ends. When a restart cuts the work before that, the feature drops its own
leftovers at the next start, such as the hold on the capture of a fork that was cut. The core does
the same for its own holds, with open work and arrivals. It never drops a feature's hold by its key,
because it can't see the feature's rows: it could drop one that a cut fetch still needs.

## What removes files

- Every 30 s, and at once after a drop that a caller waits for, the core marks ready files with no
  hold `removing`, removes the files, and then deletes the row. A child goes before its base.
- When a removal fails, the row stays `removing`. The next pass tries again, and nobody can hold it.
- `files.sweep` does the same at once, for the operator and for the images service. It also clears
  stages whose work has ended. It lists a file or a disk that no row names, and removes it only with
  `removesUnknown`: a lost or older database must not cost anybody a disk. A dry run removes
  nothing.

Clean-up runs beside all other work, because the work that it must not cut is named somewhere it
looks:

| Work that a clean-up must not cut         | What protects it                                           |
| ----------------------------------------- | ---------------------------------------------------------- |
| a commit that moves files to their name   | the row, which is stored before the files move             |
| a create, a capture, a restore            | the stage carries the name of open work                    |
| an image being written or fetched         | the `arriving` row, and a stage that the running call owns |
| a backup's upload                         | the hold on its copy, and the open files                   |
| an imp's disk during a create or a remove | the imp's row, which is first to come and last to go       |

A sweep lists the storage first and reads the live names after, through the function that
`DiskDriver.sweep` gets. What is in the list was there before the names were read, so new work can't
be mistaken for a leftover.

## Digests come later

A capture gives an ID at once. A background job reads the files and stores the digest, one set of
files at a time, at the lowest priority, base before child. It starts on files an hour after they
were made, so a disk that is gone by then costs no read. It needs no turn, since ready files never
change. `sealFiles` puts the ones it is asked for first, and works before start-up has ended. After
three failures it answers with the error, while the job goes on trying, 10 s to 10 min apart. A
digest covers the bytes and the notes. It leaves out IDs, times and the base, so equal files have
equal digests on every host, even where a copy has no base.

## The notes that go with memory

```ts
// Inside the core. Everywhere else the notes are Json, to pass on.
const notes = {
  version: 1,
  host, // the HostFacts of the host that wrote the memory
  guestLink: null, // for NetworkDriver.setUp; null on a host that needs none
  systemDrive: 'sha256:9d1e…', // the drive that the guest has open
  diskPath: '/imps/i-7/rootfs.ext4', // the path that the memory knows its disk by
  pages: 'host', // or 'huge', as recorded for the VM and never taken from a setting
  ramMib: 412, // what the guest used, for the charge of its wake
  pluggedMib: null, // nobody could read it, so charge the most
};
```

- The core parses notes when they arrive. `createFiles` answers `NOTES_UNREADABLE` for a version or
  a field that it can't read, before it writes a byte. `readColdReasons` gives the same as a reason,
  so a target can refuse before anything is handed over.
- The core compares `host` with this host's facts at each wake. A fact that the notes never had
  counts as equal. The system drive must be here, or come with the files.
- `SavedFiles.origin` says which imp wrote the memory. When another imp wakes with it, the guest
  gets a new identity before its network opens.

## Whose identity a disk holds

A guest has a machine ID and SSH host keys on its disk. A disk that goes back into an imp must not
bring those of another one.

```ts
// the core, when a restore is stored
const needsNewIdentity = shouldMakeIdentity(saved, impID);
```

- At capture, record the original imp ID as `origin` and its `needsNewIdentity` flag as
  `wasPending`. A guest still waiting for a reset can have the machine ID and keys of another imp.
- Keep both values through fetches, moves and backups, even when the checkpoint changes owners.
- Trust only a valid imp ID and a boolean recorded together for this capture. Never infer either
  value from the current owner or the live imp. If either is missing, invalid or conflicts with the
  capture record, set `origin: null` before calling `shouldMakeIdentity`.
- Keep the identity only when `origin` matches the target imp and `wasPending` is `false`. Otherwise
  request a fresh identity. Rolling back to an older checkpoint can change the machine ID and SSH
  host keys.
- Store the decision with the queued restore. Write it to the imp in the swap commit. Clear a
  pending reset only when the guest confirms success. If the reset fails or the guest sends no
  report, retry at the next boot.

## When something arrives in the middle

| Event                                          | A capture                                                         | `createFiles`                        | A removal             |
| ---------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------ | --------------------- |
| impd is killed, before the copy is whole       | the stage goes, and it never runs again: the freeze is gone       | the stage and the `arriving` row go  | the next pass goes on |
| impd is killed after that, or the host reboots | the commit is finished, and the owner finds the files by its hold | the same as above                    | the next pass goes on |
| the guest dies                                 | `synced` refuses with `FREEZE_LOST`; memory fails                 | nothing                              | nothing               |
| cancel                                         | undone while it copies; after that it is finished                 | the stage goes                       | can't be cancelled    |
| the disk fills up                              | the stage goes, the guest runs on, `DISK_FULL`                    | the same                             | frees room            |
| the same request again                         | a second capture; a label makes it `LABEL_TAKEN`                  | the same files, when the ID is given | one pass serves both  |
| an upgrade of impd                             | as a kill; a row of an unknown kind stays while it is held        | as a kill                            | the next pass goes on |

**One hard case.** A checkpoint is pinned and forked, and then its imp is removed. The commit that
deletes the imp drops the imp's own holds and those of its checkpoints. The pin still holds the
files. On ZFS the fork's disk needs them, so the core holds them for the fork as well. When the pin
is dropped, the files stay for the fork. When the fork is removed too, the next pass removes them.

## What stays as it is, and what changes

| Behaviour                                                                           | Here                                                          | Test                                                                                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Files with a name or a holder stay; a parent stays while its child does             | kept                                                          | `it keeps an artifact that a holder names`, `it keeps the files and the row of a parent while its child row exists` |
| A cut capture is undone, and a cut commit is finished                               | kept                                                          | `it undoes a capture that a restart cut, dropping the staged files and the parent hold`                             |
| Files that no row names are only reported                                           | kept                                                          | `it keeps every orphan of a lost database through start, the hourly pass and impz system gc`                        |
| A dry run removes nothing, and a caller's right is checked before the first removal | kept, in [`features/host-upkeep`](../features/host-upkeep.md) | `it refuses an XFS collection whose credential is gone, and removes nothing`                                        |
| Clean-up waits for all storage work, and refuses when a backup runs                 | dropped: holds protect the work                               | `it keeps the files of a checkpoint that is being made, when asked for orphans`                                     |
| Tags with a scope, beside holders                                                   | one kind of hold, with a label                                | the builder writes one for `LABEL_TAKEN`                                                                            |
| Checkpoints cross to another host as disk deltas                                    | kept, over a clone of the `base`                              | the delta tests of the move suites                                                                                  |
| ZFS hosts exchange a `zfs send`                                                     | dropped: ZFS hosts send blocks, as XFS hosts do               | `it moves an imp there and back, with its checkpoints, between hosts on %s`                                         |

## Designer's calls and assumptions

- The `arriving` row costs one more commit for each file set. The alternative is a leftover that
  nobody can tell from a lost database.
- The 9 s, the 30 s and the waits for a digest are inherited, not measured.

## Builder decides

- the names of the row's states, and the layout of folders and datasets

## Build steps

1. Put `Files` over the store of saved files that exists, changing nothing for a caller.
2. Migrate tags to labelled holds. Keep the old readers and writers working.
3. Add storage for arrivals in a separate migration. Then finish `Files` and `openHolds`, write the
   `arriving` row and name each stage for its work.
4. Move callers to `openHolds` one at a time. Replace each use of the storage gate with a hold or a
   stage. Delete the gate with the last one.

## Done when

Look beside each tick for the check. Unticked items remain open. Each path starts in
`services/daemon/src/`.

- [x] `it removes files after the last hold is dropped, and keeps them while any hold stays` in
      `core/files/artifacts/create-artifact-retention.test.ts`
- [x] A pinned checkpoint stays after its imp is removed:
      `it keeps a pinned checkpoint of a new key through a destroy and drops it on unpinKept` and
      `it keeps the dataset of a pinned checkpoint of a new key through a destroy and drops it on unpinKept`
      in `features/checkpoints/create-checkpoints.test.ts`
- [x] `it keeps the parent of a fork's disk on ZFS until the fork goes`:
      `it keeps the files of a fork of $from on zfs until the fork goes, for its disk is a clone of them`
      in `features/forks/create-forks.test.ts`, and
      `#removeArtifact of a legacy checkpoint keeps a checkpoint a fork holds until the fork is destroyed`,
      `#removeImpDisk retires a fork source and its checkpoint while the fork lives on` and
      `#removeImpDisk frees every snapshot once the fork goes after its source` in
      `vm/storage/zfs/zfs-backend.test.ts`
- [x] A `createFiles` that is killed just before or just after the rename leaves no row and no file:
      `it recovers a saved-file writer killed at $cut when impd starts` in
      `impd/create-impd-files.test.ts` and
      `it reclaims the files of a $form killed at $cut and keeps the source` in
      `vm/storage/zfs/zfs-backend.zfs.test.ts`
- [x] The same holds on ZFS for a kill while the rename runs, and for one between the rename and the
      mount of files that `write` wrote:
      `it reclaims the files of a $form killed at $cut and keeps the source` in
      `vm/storage/zfs/zfs-backend.zfs.test.ts`
- [x] A synced capture whose freeze ended first is refused, and a failed clone thaws the guest:
      `it discards a copy with $proof thaw proof after $elapsedMs ms` in
      `core/capture/create-synced-disk-capture.test.ts` and
      `it thaws and leaves no checkpoint when the clone fails` in
      `features/checkpoints/create-checkpoints.test.ts`
- [x] A cut capture never runs again:
      `it never copies a live disk again after restart cuts its capture` in
      `core/capture/create-synced-disk-capture.test.ts`
- [x] A sweep keeps the files of work that starts while it lists the storage:
      `#dropUnnamed keeps the files of work that starts after its list, when it takes orphans` in
      `vm/storage/create-xfs-backend.test.ts` and
      `#dropUnnamed keeps the datasets of work that starts after its list, when it takes orphans` in
      `vm/storage/zfs/zfs-backend.test.ts`
- [x] A disk goes as blocks between two ZFS hosts, as it does between two XFS hosts, because a cut
      read goes on at the byte it reached and a `zfs send` has to start again:
      `it runs no zfs send and no zfs recv for a move between two ZFS hosts`,
      `it moves an imp there and back, with its checkpoints, between hosts on %s` and
      `it goes on at the byte that a cut read of a file reached, between hosts on %s` in
      `features/moves/tickets/create-move-tickets.test.ts`
- [x] A backup uploads for an hour of the test's clock while clean-up runs, and loses nothing:
      `#runBackup uploads intact copies while a requested cleanup removes an orphan` in
      `features/backups/create-backup-service.test.ts`
- [x] A restore of a checkpoint whose disk came from another imp asks the guest for a new identity,
      and a rollback to the imp's own disk doesn't:
      `it requests a new identity when an imported checkpoint of this imp $detail` and
      `it records the settled identity on %s and preserves it only on its own disk` in
      `features/checkpoints/create-checkpoints.test.ts`
- [x] On real Firecracker, a rollback keeps the guest's identity, and each fork gets its own:
      `it restores synced bytes and keeps the same imp’s machine ID and SSH host key` and
      `it makes a fork from a checkpoint and a fork from the live disk independent imps with their own identity, which outlive their source`
      in `services/daemon/e2e/journey-checkpoints.test.ts`
- [x] `it makes an identity for a guest that is rolled back to a checkpoint from before its first boot`,
      also when a move or a backup brought that checkpoint:
      `it records the settled identity on %s and preserves it only on its own disk` and
      `it requests a new identity when an imported checkpoint of this imp $detail` in
      `features/checkpoints/create-checkpoints.test.ts`,
      `it rolls a moved imp back to its $label checkpoint with the right identity` in
      `features/moves/tickets/create-move-tickets.test.ts`, and
      `#restoreBackup brings a checkpoint from before the first boot, and a rollback to it asks for a new identity`
      in `features/backups/create-backup-service.test.ts`
- [x] `it requests a fresh identity when either capture value is missing or unreliable`:
      `it uses a migrated checkpoint’s physical key and treats its identity as unknown` in
      `features/checkpoints/create-checkpoints.test.ts`, and
      `#parseCheckpointMeta leaves identity unknown for %p` in
      `features/checkpoints/checkpoint-record.test.ts`
- [x] `it takes a system drive that it lacks, and refuses one with other bytes`:
      `it takes the system drive that it lacks, and keeps it where this host keeps its drives` and
      `it refuses a system drive with other bytes, and keeps none of it` in
      `impd/build-arrival-host.test.ts`
- [x] Memory notes of an unknown version are refused, and nothing is written:
      `it refuses memory notes of an unreadable version before calling the writer` in
      `impd/create-impd-files.test.ts`
- ~~`it drops the holds of a dead owner at start, and keeps one whose row is there`~~ Struck,
  because no sweep covers every feature. Each feature drops [its own holds](#what-holds-files), and
  a sweep by the core could drop one that a cut fetch still needs.
- [x] If you import the disk driver or the store of saved files in a feature or service,
      `bun run lint` fails. See `daemon-drivers-sealed`, `daemon-part-dependencies` and each part's
      allowed imports in [the lint rules](../../../.oxlintrc.json).
