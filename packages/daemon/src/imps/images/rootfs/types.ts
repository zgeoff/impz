// What the image config's path needs from the tar: whether /etc and /etc/imp are there, and as
// what. The last entry of a name wins, as it does when the tar is written out.
export type TarPathKind = 'missing' | 'directory' | 'symlink' | 'other';

export interface TarEntry {
  // the size rounded up to whole 4 KiB blocks, at least one block
  readonly bytes: number;
  readonly path: string | null;
  readonly kind: TarPathKind;
}

export interface TarUsage {
  readonly bytes: number;

  // one per entry, hard links included
  readonly inodes: number;

  readonly etc: TarPathKind;
  readonly etcImp: TarPathKind;
}
