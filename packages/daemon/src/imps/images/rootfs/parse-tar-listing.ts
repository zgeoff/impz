import { ImpdError } from '../../../platform/errors/impd-error';
import type { TarListing, TarOwner, TarPathKind } from './types';

const BLOCK_BYTES = 4096;

// GNU tar's `-tvvR` line: the block, type and mode, owner/group, size (or a device's
// "major,minor"), the date and time, then the name. A year has four digits or more.
const ENTRY_LINE =
  /^block (?<block>\d+): (?<type>.)(?<permission>\S{9})\s+(?<owner>\S+)\s+(?<size>\S+)\s+-?\d{4,}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s(?<name>.*)$/v;

const END_LINE = /^block (?<block>\d+): \*\* Block of NULs \*\*$/v;

// A long name, a PAX header and a sparse map are not entries of their own in the listing, and a
// sparse file shows its full length. A line that is not an entry or the end of the archive is
// refused: charging it a block would let an archive hide bytes behind a format unknown here.
export function parseTarListing(line: string): TarListing {
  const end = END_LINE.exec(line)?.groups;

  if (end !== undefined) {
    return { kind: 'end', block: Number(end['block']) };
  }

  const groups = ENTRY_LINE.exec(line)?.groups;

  if (groups === undefined) {
    throw new ImpdError('BAD_REQUEST', {
      message: `the image's tar has an entry that impd cannot read: ${line.slice(0, 200)}`,
    });
  }

  const size = groups['size'] ?? '';
  const length = /^\d+$/v.test(size) ? Number(size) : 0;
  const type = groups['type'] ?? '-';
  const parts = splitName(type, decodeEscapes(groups['name'] ?? ''));

  return {
    kind: 'entry',
    entry: {
      block: Number(groups['block']),
      bytes: Math.max(1, Math.ceil(length / BLOCK_BYTES)) * BLOCK_BYTES,
      dataBytes: length,
      path: toEntryPath(parts.own),
      kind: toPathKind(type),
      linkTarget: parts.linkTarget === null ? null : toEntryPath(parts.linkTarget),
      owner: toOwner(type, groups['permission'] ?? '', groups['owner'] ?? ''),
    },
  };
}

interface NameParts {
  readonly own: string;
  readonly linkTarget: string | null;
}

function splitName(type: string, name: string): NameParts {
  if (type === 'h') {
    const [own = name, ...target] = name.split(' link to ');

    return { own, linkTarget: target.join(' link to ') };
  }

  if (type !== 'l') {
    return { own: name, linkTarget: null };
  }

  const [own = name, ...rest] = name.split(' -> ');

  requireSafeSymlink(own, rest);

  return { own, linkTarget: null };
}

// mke2fs 1.47.2 writes one byte past its buffer for a symlink target whose length is a multiple
// of 1024.
const SYMLINK_OVERFLOW_BYTES = 1024;

// The name can hold the separator, so every way to split it is a possible target.
function requireSafeSymlink(own: string, rest: readonly string[]): void {
  for (let from = 0; from < rest.length; from += 1) {
    const target = rest.slice(from).join(' -> ');

    if (target.length > 0 && target.length % SYMLINK_OVERFLOW_BYTES === 0) {
      throw new ImpdError('BAD_REQUEST', {
        message: `the image has a symlink ${own.slice(0, 100)} whose target is ${String(target.length)} bytes long, which mke2fs cannot write safely; shorten or remove it`,
      });
    }
  }
}

const ESCAPE_LETTERS = new Map([
  ['a', '\u0007'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['v', '\v'],
]);

// GNU tar's `--quoting-style=escape`, turned back into the name's bytes, one character each.
function decodeEscapes(text: string): string {
  return text.replaceAll(
    /\\(?:(?<octal>[0-7]{1,3})|(?<letter>.))/gv,
    (_match, octal: string | undefined, letter: string | undefined) => {
      if (octal !== undefined) {
        return String.fromCodePoint(Number.parseInt(octal, 8) % 256);
      }

      return ESCAPE_LETTERS.get(letter ?? '') ?? letter ?? '';
    },
  );
}

function toEntryPath(name: string): string {
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');

  if (parts.includes('..')) {
    throw new ImpdError('BAD_REQUEST', {
      message: `the image's tar names a path with a ".." in it: ${name.slice(0, 200)}`,
    });
  }

  return parts.join('/');
}

function toPathKind(type: string): TarPathKind {
  if (type === 'd') {
    return 'directory';
  }

  return type === 'l' ? 'symlink' : 'other';
}

const FILE_TYPES = new Map([
  ['d', 0o04_0000],
  ['l', 0o12_0000],
  ['c', 0o02_0000],
  ['b', 0o06_0000],
  ['p', 0o01_0000],
]);

const REGULAR_FILE = 0o10_0000;

// A hard link has no type of its own: the counter gives it the one of the file it points at.
function toOwner(type: string, permission: string, owner: string): TarOwner {
  const ids = /^(?<uid>\d+)\/(?<gid>\d+)$/v.exec(owner)?.groups;

  return {
    mode: (FILE_TYPES.get(type) ?? REGULAR_FILE) | toPermissionBits(permission),
    uid: Number(ids?.['uid'] ?? 0),
    gid: Number(ids?.['gid'] ?? 0),
  };
}

const SPECIAL_BITS = [0o4000, 0o2000, 0o1000];

// "rwsr-x--T": the nine characters of `ls -l`, with the setuid, setgid and sticky bits in the
// execute positions.
function toPermissionBits(permission: string): number {
  const classes = [permission.slice(0, 3), permission.slice(3, 6), permission.slice(6, 9)];

  return classes.reduce((mode, text, index) => {
    const last = text[2] ?? '-';
    const read = text[0] === 'r' ? 4 : 0;
    const write = text[1] === 'w' ? 2 : 0;
    const execute = 'xst'.includes(last) ? 1 : 0;
    const special = 'sStT'.includes(last) ? (SPECIAL_BITS[index] ?? 0) : 0;

    return mode | ((read | write | execute) << (6 - 3 * index)) | special;
  }, 0);
}
