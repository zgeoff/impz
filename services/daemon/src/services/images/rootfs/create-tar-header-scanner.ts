import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { ScannedEntry, TarAttribute } from './types';

export interface TarHeaderScanner {
  readonly add: (chunk: Uint8Array) => Refused | null;

  // what the headers of the entry that starts at a 512-byte block say, as tar's `-R` numbers it
  readonly findEntry: (block: number) => ScannedEntry | null;
}

// the bytes of user attributes that the scan holds so far, and the most it may hold
interface RetainedBytes {
  bytes: number;
  readonly limitBytes: number;
}

interface TarHeaderScannerOptions {
  readonly attributeLimitBytes?: number;
}

// The user attributes that an archive holds for its files are kept in memory until the image is
// written.
const MAX_ATTRIBUTE_BYTES = 64 * 1024 ** 2;

// Reads the archive's own headers as the bytes pass, because tar's listing shows neither the
// attributes nor where a sparse file's data lies.
export function createTarHeaderScanner(options: TarHeaderScannerOptions = {}): TarHeaderScanner {
  const entries = new Map<number, ScannedEntry>();

  const retained: RetainedBytes = {
    bytes: 0,
    limitBytes: options.attributeLimitBytes ?? MAX_ATTRIBUTE_BYTES,
  };

  return {
    add: createReader(readArchive(entries, retained)),
    findEntry: (block) => entries.get(block) ?? null,
  };
}

type Request = { readonly take: number } | { readonly skip: number };

// Feeds the chunks of a stream to a generator that asks for the bytes it needs next, and ends only
// with a refusal of the stream.
function createReader(
  generator: Generator<Request, Refused, Uint8Array>,
): (chunk: Uint8Array) => Refused | null {
  const progress: { step: IteratorResult<Request, Refused>; left: number; parts: Uint8Array[] } = {
    step: generator.next(),
    left: 0,
    parts: [],
  };

  progress.left = progress.step.done === true ? 0 : sizeOfRequest(progress.step.value);

  return (chunk) => {
    let rest = chunk;

    for (;;) {
      const step = progress.step;

      if (step.done === true) {
        return step.value;
      }

      const request = step.value;
      const used = Math.min(progress.left, rest.byteLength);

      if ('take' in request) {
        progress.parts.push(rest.subarray(0, used));
      }

      rest = rest.subarray(used);
      progress.left -= used;

      if (progress.left > 0) {
        return null;
      }

      const bytes = 'take' in request ? concat(progress.parts) : new Uint8Array(0);

      progress.parts = [];
      progress.step = generator.next(bytes);
      progress.left = progress.step.done === true ? 0 : sizeOfRequest(progress.step.value);
    }
  };
}

function sizeOfRequest(request: Request): number {
  return 'take' in request ? request.take : request.skip;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));

  parts.reduce((offset, part) => {
    joined.set(part, offset);

    return offset + part.byteLength;
  }, 0);

  return joined;
}

interface PaxRecord {
  readonly key: string;
  readonly value: Uint8Array;
}

const BLOCK_BYTES = 512;

// A PAX header or a sparse map larger than this is passed over, as libarchive refuses one too.
const MAX_HEADER_BYTES = 1024 ** 2;

interface EntryHeader {
  readonly block: number;
  readonly header: Uint8Array;
  readonly type: string;
  readonly pax: readonly PaxRecord[];
}

function* readArchive(
  entries: Map<number, ScannedEntry>,
  retained: RetainedBytes,
): Generator<Request, Refused, Uint8Array> {
  let block = 0;
  let pax: PaxRecord[] = [];

  for (;;) {
    const header = yield { take: BLOCK_BYTES };
    const type = String.fromCodePoint(header[156] ?? 0);
    const size = readHeaderSize(header);
    const dataBytes = Math.ceil(size / BLOCK_BYTES) * BLOCK_BYTES;

    if (header.every((byte) => byte === 0)) {
      block += 1;
      pax = [];
    } else if (type === 'x') {
      block += 1 + dataBytes / BLOCK_BYTES;

      if (size > MAX_HEADER_BYTES) {
        yield { skip: dataBytes };
      } else {
        const body = yield { take: size };

        yield { skip: dataBytes - size };
        pax.push(...parsePaxRecords(body));
      }
    } else if (type === 'g' || type === 'L' || type === 'K') {
      block += 1 + dataBytes / BLOCK_BYTES;
      yield { skip: dataBytes };
    } else {
      const entry: EntryHeader = { block, header, type, pax };
      const blocks = yield* readEntry(entry, entries, retained);

      if (isRefused(blocks)) {
        return blocks;
      }

      block += blocks;
      pax = [];
    }
  }
}

// The size field is octal, or a big-endian number when its first byte has the top bit set.
function readHeaderSize(header: Uint8Array): number {
  const field = header.subarray(124, 136);

  if ((field[0] ?? 0) < 0x80) {
    return readOctal(field);
  }

  return field.reduce((sum, byte, index) => sum * 256 + (index === 0 ? byte & 0x7f : byte), 0);
}

function readOctal(field: Uint8Array): number {
  const digits = decodeBytes(field).replace(/[^0-7].*$/v, '');

  return digits === '' ? 0 : Number.parseInt(digits, 8);
}

// A name or a number, one character a byte, as the listing's names are.
function decodeBytes(bytes: Uint8Array): string {
  const characters = Array.from(bytes, (byte) => String.fromCodePoint(byte));

  return characters.join('');
}

// Records of `<length> <key>=<value>\n`, where the length counts the whole record.
function parsePaxRecords(body: Uint8Array): PaxRecord[] {
  const records: PaxRecord[] = [];
  let at = 0;

  while (at < body.byteLength) {
    const space = body.indexOf(0x20, at);
    const digits = decodeBytes(body.subarray(at, Math.max(space, at)));
    const length = Number(digits);

    if (space === -1 || !Number.isInteger(length) || length <= space - at + 1) {
      return records;
    }

    const record = body.subarray(space + 1, at + length - 1);
    const equals = record.indexOf(0x3d);

    if (equals > 0) {
      records.push({
        key: decodeBytes(record.subarray(0, equals)),
        value: record.slice(equals + 1),
      });
    }

    at += length;
  }

  return records;
}

// Reads an entry's extra headers and its sparse map, skips its data, and returns the blocks the
// entry takes, its header included.
function* readEntry(
  entry: Readonly<EntryHeader>,
  entries: Map<number, ScannedEntry>,
  retained: RetainedBytes,
): Generator<Request, number | Refused, Uint8Array> {
  const stored = readStoredBytes(entry);
  const dataBytes = Math.ceil(stored / BLOCK_BYTES) * BLOCK_BYTES;
  const attributes = collectAttributes(entry.pax);

  retained.bytes += attributes.reduce(
    (sum, attribute) => sum + attribute.name.length + attribute.value.byteLength,
    0,
  );

  if (retained.bytes > retained.limitBytes) {
    return buildRefused(
      'BAD_REQUEST',
      `the image's tar holds more than ${String(retained.limitBytes / 1024 ** 2)} MiB of user attributes`,
    );
  }

  // The listing of a sparse entry can arrive before its map does, so the entry is findable at
  // once, and its map fills in the bytes later.
  const scanned: { attributes: TarAttribute[]; sparseBytes: number | null } = {
    attributes,
    sparseBytes: null,
  };

  if (attributes.length > 0 || isSparse(entry)) {
    entries.set(entry.block, scanned);
  }

  const sparse = yield* readSparseMap(entry, dataBytes);

  scanned.sparseBytes = sparse.bytes;
  yield { skip: dataBytes - sparse.mapBytes };

  return 1 + sparse.extraBlocks + dataBytes / BLOCK_BYTES;
}

// Types whose size field holds no data.
const NO_DATA_TYPES = new Set(['1', '2', '3', '4', '5', '6']);

function readStoredBytes(entry: Readonly<EntryHeader>): number {
  if (NO_DATA_TYPES.has(entry.type)) {
    return 0;
  }

  const size = Number(findText(entry.pax, 'size'));

  return Number.isSafeInteger(size) ? size : readHeaderSize(entry.header);
}

function findText(pax: readonly PaxRecord[], key: string): string | undefined {
  const record = pax.findLast((candidate) => candidate.key === key);

  return record === undefined ? undefined : decodeBytes(record.value);
}

const XATTR_PREFIX = 'SCHILY.xattr.';

function collectAttributes(pax: readonly PaxRecord[]): TarAttribute[] {
  const byName = new Map<string, Uint8Array>();

  for (const record of pax) {
    if (record.key.startsWith(`${XATTR_PREFIX}user.`)) {
      byName.set(record.key.slice(XATTR_PREFIX.length), record.value);
    }
  }

  return [...byName].map(([name, value]) => ({ name, value }));
}

function isSparse(entry: Readonly<EntryHeader>): boolean {
  return entry.type === 'S' || entry.pax.some((record) => record.key.startsWith('GNU.sparse.'));
}

interface SparseMap {
  // what the file's blocks take on disk; null when the entry is not sparse or its map is unread
  readonly bytes: number | null;

  // the bytes of the entry's data that hold a map, and the blocks of extra headers before it
  readonly mapBytes: number;
  readonly extraBlocks: number;
}

const NOT_SPARSE: SparseMap = { bytes: null, mapBytes: 0, extraBlocks: 0 };

function* readSparseMap(
  entry: Readonly<EntryHeader>,
  dataBytes: number,
): Generator<Request, SparseMap, Uint8Array> {
  if (entry.type === 'S') {
    return yield* readGnuSparseMap(entry.header);
  }

  const find = (key: string) => findText(entry.pax, key);

  if (find('GNU.sparse.major') === '1') {
    return yield* readPaxMapInData(dataBytes);
  }

  const map = find('GNU.sparse.map');

  if (map !== undefined) {
    return { ...NOT_SPARSE, bytes: countSparseBytes(map.split(',').map(Number)) };
  }

  const pairs = entry.pax
    .filter((record) => record.key === 'GNU.sparse.offset' || record.key === 'GNU.sparse.numbytes')
    .map((record) => Number(decodeBytes(record.value)));

  if (find('GNU.sparse.size') !== undefined || find('GNU.sparse.realsize') !== undefined) {
    return { ...NOT_SPARSE, bytes: countSparseBytes(pairs) };
  }

  return NOT_SPARSE;
}

const GNU_SPARSE_HEADER_OFFSET = 386;
const GNU_SPARSE_HEADER_SEGMENTS = 4;
const GNU_SPARSE_EXTENSION_SEGMENTS = 21;

// The old GNU format: four segments in the header, and 21 in each extra block that follows while
// the previous block says there are more.
function* readGnuSparseMap(header: Uint8Array): Generator<Request, SparseMap, Uint8Array> {
  const numbers = readGnuSegments(header, GNU_SPARSE_HEADER_OFFSET, GNU_SPARSE_HEADER_SEGMENTS);
  let more = header[482] === 1;
  let extraBlocks = 0;

  while (more && extraBlocks * BLOCK_BYTES < MAX_HEADER_BYTES) {
    const extension = yield { take: BLOCK_BYTES };

    numbers.push(...readGnuSegments(extension, 0, GNU_SPARSE_EXTENSION_SEGMENTS));

    more = extension[504] === 1;
    extraBlocks += 1;
  }

  return { bytes: countSparseBytes(numbers), mapBytes: 0, extraBlocks };
}

function readGnuSegments(block: Uint8Array, offset: number, count: number): number[] {
  return Array.from({ length: count }, (_unused, index) => {
    const at = offset + index * 24;

    return [readOctal(block.subarray(at, at + 12)), readOctal(block.subarray(at + 12, at + 24))];
  })
    .filter(([start, length]) => start !== 0 || length !== 0)
    .flat();
}

const FS_BLOCK_BYTES = 4096;

// The bytes that the blocks of a file take once its segments are written, from a list of offsets
// and lengths in turn. A segment that cannot be read makes the count unknown.
function countSparseBytes(numbers: readonly number[]): number | null {
  if (numbers.length % 2 !== 0 || numbers.some((number) => !Number.isSafeInteger(number))) {
    return null;
  }

  const counted = { blocks: 0, end: 0 };

  for (let index = 0; index < numbers.length; index += 2) {
    const start = numbers[index] ?? 0;
    const length = numbers[index + 1] ?? 0;

    if (length > 0) {
      const first = Math.max(Math.floor(start / FS_BLOCK_BYTES), counted.end);
      const end = Math.ceil((start + length) / FS_BLOCK_BYTES);

      counted.blocks += Math.max(0, end - first);
      counted.end = Math.max(counted.end, end);
    }
  }

  return Math.max(1, counted.blocks) * FS_BLOCK_BYTES;
}

// 1.0: the map is the first part of the data, as decimal lines padded to a block: the number of
// segments, then an offset and a length for each.
function* readPaxMapInData(dataBytes: number): Generator<Request, SparseMap, Uint8Array> {
  let text = '';
  let mapBytes = 0;

  while (mapBytes < Math.min(dataBytes, MAX_HEADER_BYTES)) {
    text += decodeBytes(yield { take: BLOCK_BYTES });
    mapBytes += BLOCK_BYTES;

    const lines = text.split('\n');
    const count = Number(lines[0]);

    if (Number.isInteger(count) && lines.length > 2 * count + 1) {
      return {
        bytes: countSparseBytes(lines.slice(1, 2 * count + 1).map(Number)),
        mapBytes,
        extraBlocks: 0,
      };
    }
  }

  return { ...NOT_SPARSE, mapBytes };
}
