import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { SessionLog, SessionLogRead } from '@impz/api';
import { SESSION_LOG_READ_MAX_BYTES } from '@impz/api';
import { ImpdError } from '../../../platform/errors/impd-error';
import { writeFileDurably } from '../../../platform/process/write-file-durably';
import {
  countLogBytes,
  getGenerationBounds,
  getSegmentPath,
  readGenerationMeta,
} from './generation-log';
import type { GenerationMeta } from './generation-log';
import { planLogRead } from './plan-log-read';

export interface SessionLogReadRequest {
  readonly session: string;
  readonly executionGeneration: string;
  readonly from: number;
  readonly limit?: number | undefined;
}

export type LiveMetaReader = (generation: string) => GenerationMeta | null;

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

export function listTombstones(sessionLogsDir: string): string[] {
  const directory = join(sessionLogsDir, TOMBSTONES);

  return existsSync(directory)
    ? readdirSync(directory).filter((entry) => isGenerationName(entry))
    : [];
}

export function removeTombstone(sessionLogsDir: string, generation: string): void {
  rmSync(getTombstonePath(sessionLogsDir, generation), { force: true });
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

export function toApiSessionLog(meta: GenerationMeta): SessionLog {
  const bounds = getGenerationBounds(meta);
  const bytes = countLogBytes(meta);

  const isComplete =
    meta.state === 'ended' && meta.end !== undefined && bounds.logStart === 0 && bytes === meta.end;

  return {
    session: meta.session,
    executionGeneration: meta.executionGeneration,
    bootId: meta.bootId,
    state: meta.state,
    logStart: bounds.logStart,
    logEnd: bounds.logEnd,
    bytes,
    ...(meta.end !== undefined && { end: meta.end }),
    ...(meta.exitCode !== undefined && { exitCode: meta.exitCode }),
    complete: isComplete,
    ...(meta.stopped !== undefined && { stopped: meta.stopped }),
    startedAt: new Date(meta.startedAt),
    ...(meta.endedAt !== undefined && { endedAt: new Date(meta.endedAt) }),
  };
}

export async function readSessionLogRange(
  sessionLogsDir: string,
  readLive: LiveMetaReader,
  request: SessionLogReadRequest,
): Promise<SessionLogRead> {
  try {
    return await readRangeOnce(sessionLogsDir, readLive, request);
  } catch (error) {
    if (!isMissingFile(error)) {
      throw error;
    }

    return readRangeOnce(sessionLogsDir, readLive, request);
  }
}

function isGenerationName(name: string): boolean {
  return GENERATION_PATTERN.test(name);
}

function getTombstonePath(sessionLogsDir: string, generation: string): string {
  const name = basename(getGenerationDir(sessionLogsDir, generation));

  return join(sessionLogsDir, TOMBSTONES, name);
}

async function readRangeOnce(
  sessionLogsDir: string,
  readLive: LiveMetaReader,
  request: SessionLogReadRequest,
): Promise<SessionLogRead> {
  const meta = readMeta(sessionLogsDir, readLive, request);
  const limit = Math.min(request.limit ?? SESSION_LOG_READ_MAX_BYTES, SESSION_LOG_READ_MAX_BYTES);
  const plan = planLogRead(meta.segments, meta.origin, request.from, limit);

  if (plan.kind === 'past_end') {
    throw new ImpdError('INVALID_RESUME', {
      message: `offset ${String(request.from)} is past the end of the log, ${String(plan.logEnd)}`,
      data: { end: plan.logEnd, bufferStart: plan.logStart },
    });
  }

  const directory = getGenerationDir(sessionLogsDir, meta.executionGeneration);

  const data =
    plan.segment === null || plan.length === 0
      ? new Uint8Array(0)
      : await readSegmentBytes(
          getSegmentPath(directory, plan.segment.start),
          plan.skip,
          plan.length,
        );

  return {
    offset: plan.offset,
    ...(plan.gap !== null && { gap: plan.gap }),
    data: new Blob([data], { type: 'application/octet-stream' }),
    log: toApiSessionLog(meta),
  };
}

const GENERATION_PATTERN = /^[0-9a-f]{32}$/u;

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

function readMeta(
  sessionLogsDir: string,
  readLive: LiveMetaReader,
  request: SessionLogReadRequest,
): GenerationMeta {
  const generation = request.executionGeneration;

  const fromFile = GENERATION_PATTERN.test(generation)
    ? readGenerationMeta(getGenerationDir(sessionLogsDir, generation))
    : null;

  const meta = readLive(generation) ?? fromFile;

  if (meta?.session !== request.session) {
    throw new ImpdError('NOT_FOUND', {
      message: `no log of session ${request.session} generation ${generation}`,
      data: { kind: 'session', name: request.session },
    });
  }

  return meta;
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
