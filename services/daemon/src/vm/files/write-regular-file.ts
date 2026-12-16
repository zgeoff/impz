import {
  closeSync,
  constants,
  fchownSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';

export function setupLogFile(path: string): number {
  return openRegularFile(path, constants.O_WRONLY | constants.O_APPEND, 0o644);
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
