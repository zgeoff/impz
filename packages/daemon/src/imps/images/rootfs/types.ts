import type { SpawnProcess } from '../../../platform/process/types';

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

// A user attribute of a file, as the tar holds it. The name is bytes, one character each.
export interface TarAttribute {
  readonly name: string;
  readonly value: Uint8Array;
}

// What the headers say of the entry that starts at a block, and the listing does not: the user
// attributes, and for a sparse file the bytes its blocks take on disk.
export interface ScannedEntry {
  readonly attributes: readonly TarAttribute[];
  readonly sparseBytes: number | null;
}

// mke2fs reads only security.capability from the tar, so impd sets the user attributes after.
export interface AttributeFix {
  readonly path: string;
  readonly attributes: readonly TarAttribute[];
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
  readonly attributeFixes: readonly AttributeFix[];
}

// what the tar export needs of a subprocess: bytes in through stdin, its listing and warnings out,
// and its end
export interface TarProcess {
  readonly stdin: Pick<Bun.FileSink, 'write' | 'flush' | 'end'>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly kill: () => void;
}

interface TarSpawnOptions {
  readonly stdin: 'pipe';
  readonly stdout: 'pipe';
  readonly stderr: 'pipe';
  readonly env: Record<string, string | undefined>;
}

// Bun's spawn, or a stand-in that returns only what the export needs
/* @internal */
export type SpawnTarStandIn = (argv: string[], options: TarSpawnOptions) => TarProcess;

export type SpawnTar = SpawnProcess | SpawnTarStandIn;
