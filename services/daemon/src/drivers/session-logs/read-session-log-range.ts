import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { SESSION_LOG_READ_MAX_BYTES } from '@impz/api';
import { match } from 'ts-pattern';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { planLogRead } from '../../features/sessions/logs/plan-log-read';
import type {
  GenerationMeta,
  LiveMetaReader,
  LogRange,
  LogRead,
} from '../../features/sessions/types';
import { writeFileDurably } from '../../platform/process/write-file-durably';
import { getSegmentPath, readGenerationMeta } from './create-generation-log';

const TOMBSTONES = '.deleted';

export function getGenerationDir(sessionLogsDir: string, generation: string): string {
  const root = resolve(sessionLogsDir);
  const directory = resolve(root, generation);

  if (!isGenerationName(generation) || dirname(directory) !== root) {
    throw new Error(`session log: ${JSON.stringify(generation)} is not a generation`);
  }

  return directory;
}

export function readImpMetas(
  sessionLogsDir: string,
  readLive: LiveMetaReader,
  readStored = readGenerationMeta,
): GenerationMeta[] {
  return listEntries(sessionLogsDir)
    .filter((entry) => isGenerationName(entry))
    .flatMap((generation) => {
      const meta = readLive(generation) ?? readStored(getGenerationDir(sessionLogsDir, generation));

      return meta?.executionGeneration === generation ? [meta] : [];
    });
}

export function countStoredSegmentBytes(directory: string): number {
  return listEntries(directory).reduce((bytes, name) => {
    if (!/^[0-9]+\.seg$/u.test(name)) {
      return bytes;
    }

    const segment = lstatSync(join(directory, name));

    if (!segment.isFile()) {
      throw new Error('session log: segment is not a regular file');
    }

    return bytes + segment.size;
  }, 0);
}

export function writeTombstone(sessionLogsDir: string, generation: string): void {
  const path = getTombstonePath(sessionLogsDir, generation);

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileDurably(path, '');
}

export function probeTombstone(sessionLogsDir: string, generation: string): boolean {
  return isGenerationName(generation) && existsSync(getTombstonePath(sessionLogsDir, generation));
}

export function removeEmptyDirs(sessionLogsDir: string): void {
  for (const directory of [sessionLogsDir, dirname(sessionLogsDir)]) {
    try {
      rmdirSync(directory);
    } catch {
      return;
    }
  }
}

export function removeGenerationDir(sessionLogsDir: string, generation: string): void {
  rmSync(getGenerationDir(sessionLogsDir, generation), { recursive: true, force: true });
}

export async function readSessionLogRange(
  sessionLogsDir: string,
  readLive: LiveMetaReader,
  range: LogRange,
): Promise<LogRead | Refused> {
  try {
    return await readRangeOnce(sessionLogsDir, readLive, range);
  } catch (error) {
    if (!isMissingFile(error)) {
      throw error;
    }

    return readRangeOnce(sessionLogsDir, readLive, range);
  }
}

function getTombstonePath(sessionLogsDir: string, generation: string): string {
  const name = basename(getGenerationDir(sessionLogsDir, generation));

  return join(sessionLogsDir, TOMBSTONES, name);
}

async function readRangeOnce(
  sessionLogsDir: string,
  readLive: LiveMetaReader,
  range: LogRange,
): Promise<LogRead | Refused> {
  const meta = readMeta(sessionLogsDir, readLive, range.executionGeneration);

  if (meta?.session !== range.session) {
    return buildRefused(
      'NOT_FOUND',
      `no log of session ${range.session} generation ${range.executionGeneration}`,
      { kind: 'session', name: range.session },
    );
  }

  const limit = Math.min(range.limit ?? SESSION_LOG_READ_MAX_BYTES, SESSION_LOG_READ_MAX_BYTES);
  const plan = planLogRead(meta.segments, meta.origin, range.from, limit);

  const read = await match(plan)
    .with({ kind: 'past_end' }, (past) =>
      buildRefused(
        'INVALID_RESUME',
        `offset ${String(range.from)} is past the end of the log, ${String(past.logEnd)}`,
        { end: past.logEnd, bufferStart: past.logStart },
      ),
    )
    .with({ kind: 'read' }, async (part) => {
      const directory = getGenerationDir(sessionLogsDir, meta.executionGeneration);

      const data =
        part.segment === null || part.length === 0
          ? new Uint8Array(0)
          : await readSegmentBytes(
              getSegmentPath(directory, part.segment.start),
              part.skip,
              part.length,
            );

      return {
        offset: part.offset,
        ...(part.gap !== null && { gap: part.gap }),
        data,
        meta,
      };
    })
    .exhaustive();

  return read;
}

export function removeExpiredLogs(
  directory: string,
  readLive: LiveMetaReader,
  cutoff: number,
): void {
  for (const meta of readImpMetas(directory, readLive)) {
    if (meta.state === 'ended' && (meta.endedAt ?? 0) < cutoff) {
      removeGenerationDir(directory, meta.executionGeneration);
    }
  }
}

export function pruneTombstones(directory: string, keep?: ReadonlySet<string>): void {
  for (const generation of listTombstones(directory)) {
    if (keep?.has(generation) !== true) {
      removeTombstone(directory, generation);
    }
  }
}

function listTombstones(sessionLogsDir: string): string[] {
  const directory = join(sessionLogsDir, TOMBSTONES);

  return existsSync(directory)
    ? readdirSync(directory).filter((entry) => isGenerationName(entry))
    : [];
}

function removeTombstone(sessionLogsDir: string, generation: string): void {
  rmSync(getTombstonePath(sessionLogsDir, generation), { force: true });
}

function readMeta(
  sessionLogsDir: string,
  readLive: LiveMetaReader,
  generation: string,
): GenerationMeta | null {
  const live = readLive(generation);

  if (live !== null) {
    return live;
  }

  return isGenerationName(generation)
    ? readGenerationMeta(getGenerationDir(sessionLogsDir, generation))
    : null;
}

const GENERATION_PATTERN = /^[0-9a-f]{32}$/u;

function isGenerationName(name: string): boolean {
  return GENERATION_PATTERN.test(name);
}

async function readSegmentBytes(
  path: string,
  skip: number,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const data = new Uint8Array(length);

  const file = await open(path, 'r');

  try {
    const result = await file.read(data, 0, length, skip);

    if (result.bytesRead !== length) {
      throw new Error(`session log: read ${String(result.bytesRead)} of ${String(length)} bytes`);
    }
  } finally {
    await file.close();
  }

  return data;
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function listEntries(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (isMissingFile(error)) {
      return [];
    }

    throw error;
  }
}
