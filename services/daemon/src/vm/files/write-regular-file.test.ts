import { expect, onTestFinished, test } from 'bun:test';
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createOwnedFile,
  readOwnedFile,
  readRegularFile,
  requireSocket,
  setupLogFile,
  writeRegularFile,
} from './write-regular-file';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-vm-files-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  // the test's own uid, because a chown to another uid needs root
  const owner = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };

  return { directoryPath: directory, owner };
}

test('#writeRegularFile writes a regular file in place of a planted symlink and leaves its target untouched', () => {
  const ctx = setupTest();
  const target = join(ctx.directoryPath, 'target');
  const link = join(ctx.directoryPath, 'link');

  writeFileSync(target, 'untouched');
  symlinkSync(target, link);
  writeRegularFile(link, 'pid 1\n');

  expect(lstatSync(link).isFile()).toBeTrue();
  expect(readFileSync(link, 'utf8')).toBe('pid 1\n');
  expect(readFileSync(target, 'utf8')).toBe('untouched');
});

test('#writeRegularFile writes a regular file in place of a planted FIFO without blocking', () => {
  const ctx = setupTest();
  const fifo = join(ctx.directoryPath, 'fifo');

  Bun.spawnSync(['mkfifo', fifo]);

  writeRegularFile(fifo, 'pid 1\n');

  expect(lstatSync(fifo).isFile()).toBeTrue();
  expect(readFileSync(fifo, 'utf8')).toBe('pid 1\n');
});

test('#setupLogFile opens the log as a regular file in place of a planted symlink and leaves its target untouched', () => {
  const ctx = setupTest();
  const target = join(ctx.directoryPath, 'target');
  const link = join(ctx.directoryPath, 'link');

  writeFileSync(target, 'untouched');
  symlinkSync(target, link);

  const fd = setupLogFile(link);

  writeSync(fd, 'line\n');
  closeSync(fd);

  expect(lstatSync(link).isFile()).toBeTrue();
  expect(readFileSync(link, 'utf8')).toBe('line\n');
  expect(readFileSync(target, 'utf8')).toBe('untouched');
});

test('#setupLogFile opens the log as a regular file in place of a planted FIFO without blocking', () => {
  const ctx = setupTest();
  const fifo = join(ctx.directoryPath, 'fifo');

  Bun.spawnSync(['mkfifo', fifo]);

  const fd = setupLogFile(fifo);

  writeSync(fd, 'line\n');
  closeSync(fd);

  expect(lstatSync(fifo).isFile()).toBeTrue();
  expect(readFileSync(fifo, 'utf8')).toBe('line\n');
});

test('#readRegularFile reads a regular file', () => {
  const ctx = setupTest();
  const file = join(ctx.directoryPath, 'file');

  writeFileSync(file, 'untouched');

  expect(readRegularFile(file)).toBe('untouched');
});

test('#readRegularFile refuses to read through a symlink', () => {
  const ctx = setupTest();
  const target = join(ctx.directoryPath, 'target');
  const link = join(ctx.directoryPath, 'link');

  writeFileSync(target, 'untouched');
  symlinkSync(target, link);

  expect(() => readRegularFile(link)).toThrow('ELOOP');
});

test('#readRegularFile refuses to read a FIFO without blocking', () => {
  const ctx = setupTest();
  const fifo = join(ctx.directoryPath, 'fifo');

  Bun.spawnSync(['mkfifo', fifo]);

  expect(() => readRegularFile(fifo)).toThrowWithMessage(Error, `${fifo} is not a regular file`);
});

test('#readOwnedFile reads a regular file that the uid owns alone', () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'record');

  writeFileSync(path, 'text');

  expect(readOwnedFile(path, ctx.owner.uid)).toBe('text');
});

test('#readOwnedFile refuses a file that another uid owns', () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'record');

  writeFileSync(path, 'text');

  expect(() => readOwnedFile(path, ctx.owner.uid + 1)).toThrow(/owns alone/u);
});

test('#readOwnedFile refuses a file that a hard link also names', () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'record');

  writeFileSync(path, 'text');
  linkSync(path, join(ctx.directoryPath, 'second-name'));

  expect(() => readOwnedFile(path, ctx.owner.uid)).toThrow(/owns alone/u);
});

test('#readOwnedFile refuses to read through a symlink', () => {
  const ctx = setupTest();
  const target = join(ctx.directoryPath, 'target');
  const path = join(ctx.directoryPath, 'record');

  writeFileSync(target, 'text');
  symlinkSync(target, path);

  expect(() => readOwnedFile(path, ctx.owner.uid)).toThrow();
});

test('#createOwnedFile makes a snapshot file new in place of a planted symlink and leaves its target untouched', () => {
  const ctx = setupTest();
  const target = join(ctx.directoryPath, 'target');
  const link = join(ctx.directoryPath, 'link');

  writeFileSync(target, 'untouched');
  symlinkSync(target, link);
  createOwnedFile(link, ctx.owner);

  const made = lstatSync(link);

  expect(made.isFile()).toBeTrue();
  expect(made.size).toBe(0);
  expect(made.mode & 0o777).toBe(0o600);
  expect(readFileSync(target, 'utf8')).toBe('untouched');
});

test('#createOwnedFile makes a snapshot file new in place of a planted FIFO', () => {
  const ctx = setupTest();
  const fifo = join(ctx.directoryPath, 'fifo');

  Bun.spawnSync(['mkfifo', fifo]);

  createOwnedFile(fifo, ctx.owner);

  const made = lstatSync(fifo);

  expect(made.isFile()).toBeTrue();
  expect(made.size).toBe(0);
  expect(made.mode & 0o777).toBe(0o600);
});

test('#createOwnedFile makes a snapshot file new and empty in place of an old one', () => {
  const ctx = setupTest();
  const file = join(ctx.directoryPath, 'mem');

  writeFileSync(file, 'old snapshot');
  createOwnedFile(file, ctx.owner);

  const made = lstatSync(file);

  expect(made.isFile()).toBeTrue();
  expect(made.size).toBe(0);
  expect(made.mode & 0o777).toBe(0o600);
  expect(made.uid).toBe(ctx.owner.uid);
});

test('#requireSocket accepts a socket', () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'api.sock');
  const server = Bun.listen({ unix: path, socket: { data: () => {} } });

  onTestFinished(() => {
    server.stop(true);
  });

  expect(() => {
    requireSocket(path);
  }).not.toThrow();
});

test('#requireSocket refuses a symlink to a socket', () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'api.sock');
  const link = join(ctx.directoryPath, 'sock-link');
  const server = Bun.listen({ unix: path, socket: { data: () => {} } });

  onTestFinished(() => {
    server.stop(true);
  });

  symlinkSync(path, link);

  expect(() => {
    requireSocket(link);
  }).toThrowWithMessage(Error, `${link} is not a socket`);
});

test('#requireSocket refuses a FIFO in place of a socket', () => {
  const ctx = setupTest();
  const fifo = join(ctx.directoryPath, 'fifo');

  Bun.spawnSync(['mkfifo', fifo]);

  expect(() => {
    requireSocket(fifo);
  }).toThrowWithMessage(Error, `${fifo} is not a socket`);
});
