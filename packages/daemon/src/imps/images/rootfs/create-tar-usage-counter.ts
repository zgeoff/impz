import { parseTarListing } from './parse-tar-listing';
import type { TarEntry, TarOwner, TarPathKind, TarUsage } from './types';

export interface TarUsageCounter {
  readonly add: (line: string) => void;
  readonly read: () => TarUsage;
}

// An entry the next one has not closed yet: its data runs to that entry's block.
interface OpenEntry {
  readonly block: number;
  readonly dataBytes: number;
}

interface CounterState {
  bytes: number;
  allocatedBytes: number;
  inodes: number;
  open: OpenEntry | null;
  readonly owners: Map<string, TarOwner>;
  readonly kinds: Map<string, TarPathKind>;
  readonly implicitDirectories: string[];
  readonly linkFixes: { path: string; mode: number; uid: number; gid: number }[];
}

// Reads tar's `-tvvR` listing a line at a time. A name an entry holds below a directory that no
// entry has made yet gets that directory as an entry of its own, because mke2fs fails on a name
// whose parent is not in the archive before it.
export function createTarUsageCounter(): TarUsageCounter {
  const state: CounterState = {
    bytes: 0,
    allocatedBytes: 0,
    inodes: 0,
    open: null,
    owners: new Map(),
    kinds: new Map(),
    implicitDirectories: [],
    linkFixes: [],
  };

  return {
    add: (line) => {
      const listing = parseTarListing(line);

      if (listing.kind === 'end') {
        closeOpenEntry(state, listing.block);

        return;
      }

      addEntry(state, listing.entry);
    },
    read: () => ({
      bytes: state.bytes,
      allocatedBytes:
        state.allocatedBytes + (state.open === null ? 0 : toBlocks(state.open.dataBytes)),
      inodes: state.inodes,
      etc: state.kinds.get('etc') ?? 'missing',
      etcImp: state.kinds.get('etc/imp') ?? 'missing',
      imageConfig: state.kinds.get('etc/imp/image.json') ?? 'missing',
      implicitDirectories: [...state.implicitDirectories],
      linkFixes: [...state.linkFixes],
    }),
  };
}

function closeOpenEntry(state: CounterState, nextBlock: number): void {
  const open = state.open;

  if (open === null) {
    return;
  }

  // the header takes the first block, and a name or attribute header takes more
  const heldBytes = Math.max(0, nextBlock - open.block - 1) * 512;

  state.allocatedBytes += toBlocks(Math.min(open.dataBytes, heldBytes));
  state.open = null;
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
