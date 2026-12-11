# macOS APFS storage

Add an unprivileged APFS adapter for [saved disks and memory](../../architecture/storage/artifacts.md).
Clone disks when capturing artifacts, creating imps, restoring disks and making backups. Check the
ext4 writer before shipping.

## Shape

```mermaid
flowchart LR
  freeze[Caller freezes guest and disk syncs] --> capture[Adapter attempts clone]
  capture -->|Success or failure| thaw[Caller thaws guest]
```

## Contracts

Select APFS explicitly.

```ts
const config = loadConfig({ IMP_STORAGE_BACKEND: 'apfs' });
const storage = createStorageBackend(config);
// Returns a StorageBackend with kind 'apfs'.

// vm-config
type StorageBackendKind = 'xfs' | 'zfs' | 'apfs';
```

Implement the current `StorageBackend`. Accept `apfs` in system info and move host metadata. Keep
`openMoveSource` for checkpoint history in [set moves](../../architecture/storage/moves.md). Keep
`createBackupCopy` and `openBackupTree` for [backups](../../architecture/storage/backups.md).

## Constraints

- Refuse to start unless the data directory is on APFS.
- Keep every clone source and destination on the data volume.
- Use `clonefile` in `captureArtifactDisk`. When the guest is running, rely on
  [full disk synchronization](./vz-runner.md#the-vm). Clone while the caller keeps the guest
  filesystem frozen.
- Handle every `DiskSource` in `createImpDisk`. Clone the disk from an artifact or imp. Create an
  empty file for an empty source.
- Fail the clone operation when `clonefile` fails.
- Return an empty list from `readDiskOrigins` because clones survive deletion of their sources.
- Preserve the bytes of the [vz save file](./vz-runner.md#memory-files).
- Report the volume's used and available bytes in `readUsage`.
- Record logical artifact sizes on APFS.
- Return an empty imp map from `measureUsage`. Mark the result partial when the caller asks to
  measure any imps.

## Decisions

- Create ext4 filesystems in the image writer because the adapter runs without root.

## Designer's calls and assumptions

- Require clones to avoid allocating a second full disk.
- Omit per-imp usage until the adapter can distinguish shared blocks.

## Builder decides

- Choose how to call `clonefile` and read APFS usage.
- Choose how to build and ship e2fsprogs for macOS.

## Out of scope

- Adopting data from another backend.

## Open questions

- Before shipping, build e2fsprogs with libarchive on Mac CI and pass the `readMke2fsTarFailure`
  probe there.
