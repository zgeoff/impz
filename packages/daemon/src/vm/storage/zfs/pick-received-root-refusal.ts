export interface RootEntry {
  readonly name: string;

  // as lstat sees it, which never follows a link
  readonly kind: 'file' | 'symlink' | 'directory' | 'other';
  readonly sizeBytes: number;
}

// An imp's disk dataset is a clone of its image's, so it keeps the image's OCI config beside the
// disk, which nothing reads from an imp's dataset.
const MAX_CONFIG_BYTES = 1024 * 1024;

// Why the root of a received disk dataset is not one regular file, `rootfs.ext4`, of the disk's
// length, with at most a regular `config.json` of up to 1 MiB beside it, or null when it is.
export function pickReceivedRootRefusal(
  entries: readonly RootEntry[],
  diskBytes: number,
): string | null {
  const disk = entries.find((entry) => entry.name === 'rootfs.ext4');
  const config = entries.find((entry) => entry.name === 'config.json');

  if (disk === undefined || entries.length !== (config === undefined ? 1 : 2)) {
    return `the received disk holds [${entries.map((each) => each.name).join(', ')}], where it holds rootfs.ext4 and at most config.json`;
  }

  if (disk.kind !== 'file') {
    return `the received rootfs.ext4 is a ${disk.kind}, not a regular file`;
  }

  if (disk.sizeBytes !== diskBytes) {
    return `the received rootfs.ext4 is ${String(disk.sizeBytes)} bytes long, where the move's disk is ${String(diskBytes)}`;
  }

  if (config !== undefined && (config.kind !== 'file' || config.sizeBytes > MAX_CONFIG_BYTES)) {
    return `the received config.json is a ${config.kind} of ${String(config.sizeBytes)} bytes, not a regular file of up to 1 MiB`;
  }

  return null;
}
