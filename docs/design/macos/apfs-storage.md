# macOS: APFS storage

- **Status:** draft

The `apfs` backend is the `StorageBackend` that the [artifact service](../artifacts.md) uses on a
Mac. It stores every artifact's files with `clonefile`, as the XFS backend stores them with a
reflink, and runs as an unprivileged user. impd writes image filesystems with its own build of
e2fsprogs, and hands the backend finished files.

## Shape

```mermaid
flowchart LR
  svc[ArtifactService] --> be[apfs StorageBackend]
  writer["impd's mke2fs -d tar"] -->|finished ext4| svc
  be --> clone[clonefile]
```

## Contracts

`createApfsBackend` implements `StorageBackend` from the artifacts design with `kind: 'apfs'`.
`CapturedDisk.dependsOn` is always empty: a clone on APFS shares blocks but depends on nothing.

## Constraints

- impd's data directory sits on an APFS volume. impd refuses to start the `apfs` backend on any
  other filesystem.
- `captureDisk` clones the imp's disk file with `clonefile`, while the guest's filesystem is frozen.
  The [vz runner](./vz-runner.md#the-vm) attaches disks with full synchronization, so the freeze
  reaches the file first.
- `createImpDisk` clones an artifact's disk with `clonefile` and grows the file. The guest agent
  grows the filesystem online at boot, as it does on Linux.
- impd stores a `vz` save file as the helper writes it. Apple encrypts the file, so it holds no zero
  pages, and punching holes in it frees nothing.
- `readUsage` reports the volume's size and free space. A clone's shared blocks count once, so
  artifacts report their logical size only.
- impd on macOS ships its own e2fsprogs, built with libarchive, and writes an image's ext4 file with
  the same `mke2fs -d <tar>` as on Linux. Until a build on the Mac CI runner settles the
  [open question](../artifacts.md#open-questions), don't ship the APFS backend.

## Decisions

- **The backend does no filesystem work.** Every ext4 image arrives finished from impd's writer, so
  the backend needs no root.

## Builder decides

- How the backend measures an artifact's size, as long as `readUsage` stays correct for the volume.
- How impd's e2fsprogs build is made and shipped.

## Out of scope

- Usage per artifact that counts shared blocks. APFS gives no per-file extent sharing that impd can
  read without privileges.
