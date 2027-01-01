import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { TarHeaderScanner } from './create-tar-header-scanner';
import { parseTarListing } from './parse-tar-listing';
import type { TarAttribute, TarEntry, TarOwner, TarPathKind, TarUsage } from './types';

export interface TarUsageCounter {
  readonly add: (line: string) => Refused | null;
  readonly read: () => TarUsage;
}

// An entry the next one has not closed yet: its data runs to that entry's block.
interface OpenEntry {
  readonly block: number;
  readonly dataBytes: number;
}

interface CounterState {
  readonly scan: TarHeaderScanner['findEntry'];
  bytes: number;
  allocatedBytes: number;
  inodes: number;
  open: OpenEntry | null;
  readonly owners: Map<string, TarOwner>;
  readonly kinds: Map<string, TarPathKind>;
  readonly attributes: Map<string, readonly TarAttribute[]>;
  readonly implicitDirectories: string[];
  readonly linkFixes: { path: string; mode: number; uid: number; gid: number }[];
}

// Reads tar's `-tvvR` listing a line at a time, with what the archive's own headers say of each
// entry. A name an entry holds below a directory that no entry has made yet gets that directory as
// an entry of its own, because mke2fs fails on a name whose parent is not in the archive before it.
export function createTarUsageCounter(scan: TarHeaderScanner['findEntry']): TarUsageCounter {
  const state: CounterState = {
    scan,
    bytes: 0,
    allocatedBytes: 0,
    inodes: 0,
    open: null,
    owners: new Map(),
    kinds: new Map(),
    attributes: new Map(),
    implicitDirectories: [],
    linkFixes: [],
  };

  return {
    add: (line) => {
      const listing = parseTarListing(line);

      if (isRefused(listing)) {
        return listing;
      }

      if (listing.kind === 'end') {
        closeOpenEntry(state, listing.block);
      } else {
        addEntry(state, listing.entry);
      }

      return null;
    },
    read: () => ({
      bytes: state.bytes,
      allocatedBytes:
        state.allocatedBytes + (state.open === null ? 0 : readEntryBytes(state, state.open, null)),
      inodes: state.inodes,
      etc: state.kinds.get('etc') ?? 'missing',
      etcImp: state.kinds.get('etc/imp') ?? 'missing',
      imageConfig: state.kinds.get('etc/imp/image.json') ?? 'missing',
      implicitDirectories: [...state.implicitDirectories],
      linkFixes: [...state.linkFixes],
      attributeFixes: [...state.attributes].map(([path, attributes]) => ({ path, attributes })),
    }),
  };
}

function closeOpenEntry(state: CounterState, nextBlock: number): void {
  const open = state.open;

  if (open === null) {
    return;
  }

  state.allocatedBytes += readEntryBytes(state, open, nextBlock);
  state.open = null;
}

// A sparse file takes what its map says, which the archive's headers hold by the time the next
// entry is listed. Another entry takes its data, at most what the archive holds before the next
// entry.
function readEntryBytes(
  state: Readonly<CounterState>,
  open: Readonly<OpenEntry>,
  nextBlock: number | null,
): number {
  const sparseBytes = state.scan(open.block)?.sparseBytes ?? null;

  if (sparseBytes !== null) {
    return sparseBytes;
  }

  // the header takes the first block, and a name or attribute header takes more
  const heldBytes =
    nextBlock === null ? open.dataBytes : Math.max(0, nextBlock - open.block - 1) * 512;

  return toBlocks(Math.min(open.dataBytes, heldBytes));
}

const BLOCK_BYTES = 4096;

function toBlocks(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / BLOCK_BYTES)) * BLOCK_BYTES;
}

const WATCHED = new Set(['etc', 'etc/imp', 'etc/imp/image.json']);

function addEntry(state: CounterState, entry: Readonly<TarEntry>): void {
  closeOpenEntry(state, entry.block);

  state.bytes += entry.bytes;
  state.inodes += 1;
  state.open = { block: entry.block, dataBytes: entry.dataBytes };

  addImplicitDirectories(state, entry.path);

  if (entry.path === '') {
    return;
  }

  state.owners.set(entry.path, readOwner(state, entry));

  writeAttributes(state, entry, state.scan(entry.block)?.attributes ?? []);

  if (WATCHED.has(entry.path)) {
    state.kinds.set(entry.path, entry.kind);
  }
}

// the owner of a directory that the archive names only as the parent of an entry: root's, 0755
const IMPLICIT_DIRECTORY: TarOwner = { mode: 0o04_0755, uid: 0, gid: 0 };

function addImplicitDirectories(state: CounterState, path: string): void {
  const names = path.split('/');

  for (let depth = 1; depth < names.length; depth += 1) {
    const parent = names.slice(0, depth).join('/');

    if (state.owners.has(parent)) {
      continue;
    }

    state.owners.set(parent, IMPLICIT_DIRECTORY);
    state.implicitDirectories.push(parent);

    state.bytes += BLOCK_BYTES;
    state.allocatedBytes += BLOCK_BYTES;
    state.inodes += 1;

    if (WATCHED.has(parent) && !state.kinds.has(parent)) {
      state.kinds.set(parent, 'directory');
    }
  }
}

// A hard link takes the owner of its target, and is recorded as a fix when its own header
// disagrees, because mke2fs applies the header to the file the two share.
function readOwner(state: CounterState, entry: Readonly<TarEntry>): TarOwner {
  if (entry.linkTarget === null) {
    return entry.owner;
  }

  const target = state.owners.get(entry.linkTarget);

  if (target === undefined) {
    return entry.owner;
  }

  const header = entry.owner;

  if (
    (header.mode & 0o7777) !== (target.mode & 0o7777) ||
    header.uid !== target.uid ||
    header.gid !== target.gid
  ) {
    state.linkFixes.push({ path: entry.path, ...target });
  }

  return target;
}

// The last entry of a name decides its attributes. A hard link shares its target's file, so its own
// header leaves them alone.
function writeAttributes(
  state: CounterState,
  entry: Readonly<TarEntry>,
  attributes: readonly TarAttribute[],
): void {
  if (entry.linkTarget !== null) {
    return;
  }

  if (attributes.length === 0) {
    state.attributes.delete(entry.path);
  } else {
    state.attributes.set(entry.path, attributes);
  }
}
