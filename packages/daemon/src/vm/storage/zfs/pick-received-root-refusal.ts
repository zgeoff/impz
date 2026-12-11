export interface RootEntry {
  readonly name: string;

  // as lstat sees it, which never follows a link
  readonly kind: 'file' | 'symlink' | 'directory' | 'other';
  readonly sizeBytes: number;
}

// Why the root of a received disk dataset is not one regular file, `rootfs.ext4`, of the disk's
// length, or null when it is.
export function pickReceivedRootRefusal(
  entries: readonly RootEntry[],
  diskBytes: number,
): string | null {
  const [entry] = entries;

  if (entries.length !== 1 || entry?.name !== 'rootfs.ext4') {
    return `the received disk holds [${entries.map((each) => each.name).join(', ')}], where it holds rootfs.ext4 alone`;
  }

  if (entry.kind !== 'file') {
    return `the received rootfs.ext4 is a ${entry.kind}, not a regular file`;
  }

  if (entry.sizeBytes !== diskBytes) {
    return `the received rootfs.ext4 is ${String(entry.sizeBytes)} bytes long, where the move's disk is ${String(diskBytes)}`;
  }

  return null;
}
