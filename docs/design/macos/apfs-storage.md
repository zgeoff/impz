# macOS: APFS storage

- **Status:** draft

The `apfs` backend is the `StorageBackend` that the [artifact substrate](../artifacts.md) uses on a
Mac. It stores every artifact's files with `clonefile`, as the XFS backend stores them with a
reflink, and runs as an unprivileged user. It never makes a filesystem and never sets a file's
owner, because the artifact service hands it finished files.

## Shape

```mermaid
flowchart LR
  svc[ArtifactService] --> be[apfs StorageBackend]
  writer["mke2fs -d tar"] -->|finished ext4| svc
  be --> clone[clonefile]
  be --> punch[F_PUNCHHOLE]
```

## Contracts

`createApfsBackend` implements `StorageBackend` from the artifacts design with `kind: 'apfs'`.
`CapturedDisk.dependsOn` is always empty: a clone on APFS shares blocks but depends on nothing.

## Constraints

- impd's data directory sits on an APFS volume. impd refuses to start the `apfs` backend on any
  other filesystem.
- `captureDisk` from an imp clones the imp's disk file with `clonefile`, while the guest's
  filesystem is frozen.
- `createImpDisk` clones an artifact's disk with `clonefile` and grows the file. The guest agent
  grows the filesystem online at boot, as it does on Linux.
- impd punches the holes in a memory file with `F_PUNCHHOLE`, where Linux uses
  `fallocate --dig-holes`.
- `readUsage` reports the volume's size and free space. A clone's shared blocks count once, so
  artifacts report their logical size only.
- impd writes an image's ext4 file with the same `mke2fs -d <tar>` as on Linux, from an e2fsprogs
  build that reads tarballs.

## Decisions

- **No filesystem work on the host.** Every ext4 image arrives finished, so the backend needs no
  root and no Linux tools.

## Builder decides

- How the backend measures an artifact's size, as long as `readUsage` stays correct for the volume.

## Out of scope

- Usage per artifact that counts shared blocks. APFS gives no per-file extent sharing that impd can
  read without privileges.
