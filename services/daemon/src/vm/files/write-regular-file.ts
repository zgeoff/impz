import {
  closeSync,
  constants,
  fchownSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { isRecord } from '@zgeoff/std';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

interface LogLimits {
  readonly maxBytes: number;

  // how much of the end a trim leaves, well under the maximum, so a guest that never stops writing
  // costs a rewrite of the end only once per refill
  readonly keptBytes: number;
}

const MIB = 1024 * 1024;
const LOG_LIMITS: LogLimits = { maxBytes: 4 * MIB, keptBytes: MIB };

export function setupLogFile(path: string, limits: LogLimits = LOG_LIMITS): number {
  trimLogFile(path, limits);

  return openRegularFile(path, constants.O_WRONLY | constants.O_APPEND, 0o644);
}

// The writer holds the log open and appends, so the trim keeps the same file, and the next write
// lands after what it kept. A line written during the trim can be lost. A log that cannot be trimmed
// stops no launch.
export function trimLogFile(path: string, limits: LogLimits = LOG_LIMITS): void {
  try {
    trimToEnd(path, limits);
  } catch (error) {
    getImpdLogger('disk').warning('could not trim {path}: {error}', {
      path,
      error: getErrorMessage(error),
    });
  }
}

export function writeRegularFile(path: string, text: string): void {
  const fd = openRegularFile(path, constants.O_WRONLY, 0o644);

  try {
    ftruncateSync(fd, 0);
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

// impd opens these as root beside a VM that may plant a symlink, or a FIFO,
// which would block the event loop
const SAFE_FLAGS = constants.O_NOFOLLOW | constants.O_NONBLOCK;

function openRegularFile(path: string, flags: number, mode: number): number {
  try {
    const fd = openSync(path, flags | constants.O_CREAT | SAFE_FLAGS, mode);

    if (fstatSync(fd).isFile()) {
      return fd;
    }

    closeSync(fd);
  } catch (error) {
    if (!isNotRegular(error)) {
      throw error;
    }
  }

  // unlink never follows; a file planted again in between fails the create
  rmSync(path, { force: true, recursive: true });

  return openSync(path, flags | constants.O_CREAT | constants.O_EXCL | SAFE_FLAGS, mode);
}

function trimToEnd(path: string, limits: LogLimits): void {
  let fd: number;

  try {
    fd = openSync(path, constants.O_RDWR | SAFE_FLAGS);
  } catch (error) {
    if (isMissing(error) || isNotRegular(error)) {
      return;
    }

    throw error;
  }

  try {
    const stat = fstatSync(fd);

    // a jailed VMM can plant a hard link here to another file it can reach
    if (stat.isFile() && stat.nlink === 1 && stat.size > limits.maxBytes) {
      const kept = readEnd(fd, stat.size, limits.keptBytes);
      let written = 0;

      // a disk too full to take the write still gets its space back
      try {
        written = writeSync(fd, kept, 0, kept.length, 0);
      } finally {
        ftruncateSync(fd, written);
      }
    }
  } finally {
    closeSync(fd);
  }
}

function readEnd(fd: number, sizeBytes: number, maxBytes: number): Buffer {
  const start = Math.max(0, sizeBytes - maxBytes);
  const end = Buffer.alloc(sizeBytes - start);
  const count = readSync(fd, end, 0, end.length, start);

  return end.subarray(0, count);
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error['code'] === 'ENOENT';
}

// ELOOP: a symlink; ENXIO: a FIFO with no reader
function isNotRegular(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  return error.code === 'ELOOP' || error.code === 'ENXIO' || error.code === 'EISDIR';
}

export function createZeroedFile(path: string, sizeBytes: number): number {
  const fd = openRegularFile(path, constants.O_RDWR, 0o644);

  ftruncateSync(fd, 0);
  ftruncateSync(fd, sizeBytes);

  return fd;
}

export function readRegularFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | SAFE_FLAGS);

  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`${path} is not a regular file`);
    }

    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function readRegularFileEnd(path: string, maxBytes: number): string {
  const fd = openSync(path, constants.O_RDONLY | SAFE_FLAGS);

  try {
    const stat = fstatSync(fd);

    if (!stat.isFile()) {
      throw new Error(`${path} is not a regular file`);
    }

    return readEnd(fd, stat.size, maxBytes).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

// A file that another uid owns, or that a hard link also names, may hold what a jailed VM wrote.
export function readOwnedFile(path: string, uid: number): string {
  const fd = openSync(path, constants.O_RDONLY | SAFE_FLAGS);

  try {
    const stat = fstatSync(fd);

    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1) {
      throw new Error(`${path} is not a regular file that uid ${String(uid)} owns alone`);
    }

    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function createOwnedFile(path: string, owner: Readonly<{ uid: number; gid: number }>): void {
  rmSync(path, { force: true, recursive: true });

  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | SAFE_FLAGS,
    0o600,
  );

  try {
    fchownSync(fd, owner.uid, owner.gid);
  } finally {
    closeSync(fd);
  }
}

export function requireSocket(path: string): void {
  if (!lstatSync(path).isSocket()) {
    throw new Error(`${path} is not a socket`);
  }
}
