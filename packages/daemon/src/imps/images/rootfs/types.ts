// What the image config's path needs from the tar: whether /etc, /etc/imp and the config file are
// there, and as what. The last entry of a name wins, as it does when mke2fs writes the image.
export type TarPathKind = 'missing' | 'directory' | 'symlink' | 'other';

export interface TarOwner {
  // the whole i_mode: the file type bits and the permission bits
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
}

export interface TarEntry {
  // the 512-byte block of the archive that the entry starts at
  readonly block: number;

  // the size rounded up to whole 4 KiB blocks, at least one block
  readonly bytes: number;

  // the size as the listing gives it
  readonly dataBytes: number;

  // the name as bytes, one character each, with no leading `./` or `/` and no trailing `/`
  readonly path: string;
  readonly kind: TarPathKind;

  // the name of the file that a hard link points at, as `path` is written
  readonly linkTarget: string | null;

  // a hard link carries the owner of its header, which mke2fs applies to the file it shares
  readonly owner: TarOwner;
}

export type TarListing =
  | { readonly kind: 'entry'; readonly entry: TarEntry }
  | { readonly kind: 'end'; readonly block: number };

// A hard link whose header disagrees with the file it points at. mke2fs gives the shared file the
// link's owner and mode, so the image writer sets them back from the target's.
export interface LinkFix extends TarOwner {
  readonly path: string;
}

export interface TarUsage {
  // the size of each entry in whole blocks, as a sparse file's full length: what the limit counts
  readonly bytes: number;

  // what the entries take on disk, a sparse file at the data its tar holds: what sizes the image
  readonly allocatedBytes: number;

  // one per entry and per implicit directory, hard links included
  readonly inodes: number;

  readonly etc: TarPathKind;
  readonly etcImp: TarPathKind;
  readonly imageConfig: TarPathKind;

  // the directories that entries name below and the archive has no entry for, shallowest first
  readonly implicitDirectories: readonly string[];
  readonly linkFixes: readonly LinkFix[];
}
