export interface TarArchiveEntry {
  readonly name: string;
  readonly type: 'file' | 'directory' | 'symlink' | 'hardlink' | 'chardev';
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly content?: string;

  // the target of a link; one longer than 100 bytes goes in a PAX linkpath record
  readonly linkName?: string;
  readonly major?: number;
  readonly minor?: number;

  // each value is written raw as a PAX SCHILY.xattr record, which is how a tar holds an
  // extended attribute such as a file capability
  readonly xattrs?: Readonly<Record<string, Uint8Array>>;
}

const BLOCK = 512;

const TYPE_FLAGS = {
  file: '0',
  directory: '5',
  symlink: '2',
  hardlink: '1',
  chardev: '3',
} as const;

// A tar from entries that a test could not make on disk without root: an owner other than the
// test's own, a device node and a file capability.
export function buildTarArchive(entries: readonly TarArchiveEntry[]): Uint8Array {
  const blocks = entries.flatMap((entry) => {
    const content = new TextEncoder().encode(entry.content ?? '');

    const records = buildPaxRecords(entry);

    return [
      ...(records.length === 0 ? [] : buildPaxHeader(entry.name, records)),
      buildHeader(entry, TYPE_FLAGS[entry.type], content.byteLength),
      ...padToBlock(content),
    ];
  });

  return concat([...blocks, new Uint8Array(BLOCK * 2)]);
}

const LINK_NAME_BYTES = 100;

function buildPaxRecords(entry: TarArchiveEntry): (readonly [string, Uint8Array])[] {
  const encoder = new TextEncoder();

  const linkName = encoder.encode(entry.linkName ?? '');

  return [
    ...(linkName.byteLength > LINK_NAME_BYTES ? [['linkpath', linkName] as const] : []),
    ...Object.entries(entry.xattrs ?? {}).map(
      ([key, value]) => [`SCHILY.xattr.${key}`, value] as const,
    ),
  ];
}

function buildPaxHeader(
  name: string,
  pairs: readonly (readonly [string, Uint8Array])[],
): Uint8Array[] {
  const encoder = new TextEncoder();

  const records = pairs.map(([key, value]) => {
    const body = concat([encoder.encode(` ${key}=`), value, encoder.encode('\n')]);

    // the record's length counts its own digits
    const digits = String(body.byteLength + String(body.byteLength).length).length;
    const length = body.byteLength + digits;

    return concat([encoder.encode(String(length)), body]);
  });

  const content = concat(records);

  const header = buildHeader(
    {
      name: `PaxHeaders/${name}`,
      type: 'file',
      mode: 0o644,
      uid: 0,
      gid: 0,
    },
    'x',
    content.byteLength,
  );

  return [header, ...padToBlock(content)];
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));

  parts.reduce((offset, part) => {
    joined.set(part, offset);

    return offset + part.byteLength;
  }, 0);

  return joined;
}

function buildHeader(entry: TarArchiveEntry, flag: string, size: number): Uint8Array {
  const header = new Uint8Array(BLOCK);
  const encoder = new TextEncoder();

  const put = (offset: number, text: string, width: number) => {
    header.set(encoder.encode(text).slice(0, width), offset);
  };

  put(0, entry.name, 100);
  put(100, toOctalField(entry.mode, 8), 8);
  put(108, toOctalField(entry.uid, 8), 8);
  put(116, toOctalField(entry.gid, 8), 8);
  put(124, toOctalField(size, 12), 12);
  put(136, toOctalField(0, 12), 12);
  put(148, '        ', 8);
  put(156, flag, 1);
  put(157, entry.linkName ?? '', 100);
  put(257, 'ustar\0', 6);
  put(263, '00', 2);
  put(329, toOctalField(entry.major ?? 0, 8), 8);
  put(337, toOctalField(entry.minor ?? 0, 8), 8);

  const checksum = header.reduce((sum, byte) => sum + byte, 0);

  put(148, `${checksum.toString(8).padStart(6, '0')}\0 `, 8);

  return header;
}

function toOctalField(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function padToBlock(content: Uint8Array): Uint8Array[] {
  if (content.byteLength === 0) {
    return [];
  }

  const padded = new Uint8Array(Math.ceil(content.byteLength / BLOCK) * BLOCK);

  padded.set(content);

  return [padded];
}
