import type { TarEntry, TarPathKind } from './types';

const BLOCK_BYTES = 4096;

// GNU tar's `-tvv` line: type and mode, owner/group, size (or a device's "major,minor"), the
// date and time, then the name.
const LISTING_LINE =
  /^(?<type>.)\S{9}\s+\S+\s+(?<size>\S+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s(?<name>.*)$/v;

// A GNU long name, a PAX header and a sparse map are not entries of their own in the listing,
// and a sparse file shows its full length, which is what ext4 reserves.
export function parseTarListing(line: string): TarEntry {
  const groups = LISTING_LINE.exec(line)?.groups;

  if (groups === undefined) {
    return { bytes: BLOCK_BYTES, path: null, kind: 'other' };
  }

  const size = groups['size'] ?? '';
  const length = /^\d+$/v.test(size) ? Number(size) : 0;
  const type = groups['type'] ?? '-';

  return {
    bytes: Math.max(1, Math.ceil(length / BLOCK_BYTES)) * BLOCK_BYTES,
    path: toEntryPath(type, groups['name'] ?? ''),
    kind: toPathKind(type),
  };
}

function toEntryPath(type: string, name: string): string {
  const separator = type === 'l' ? ' -> ' : ' link to ';
  const own = type === 'l' || type === 'h' ? (name.split(separator)[0] ?? name) : name;

  return own.replace(/^(?:\.\/)+/v, '').replace(/\/+$/v, '');
}

function toPathKind(type: string): TarPathKind {
  if (type === 'd') {
    return 'directory';
  }

  return type === 'l' ? 'symlink' : 'other';
}
