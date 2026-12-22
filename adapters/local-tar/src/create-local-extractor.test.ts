import { expect, mock, onTestFinished, test } from 'bun:test';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalExtractor } from './create-local-extractor';
import { createStubAgentTar } from './test-utils/create-stub-agent-tar';

async function setupTest() {
  const root = await mkdtemp(join(tmpdir(), 'cp-'));

  onTestFinished(() => rm(root, { recursive: true, force: true }));

  return { root };
}

test('it keeps modes and symlinks and reads the total from the first entry', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');

  const progress = {
    setTotal: mock<(bytes: number) => void>(),
    add: mock<(bytes: number) => void>(),
    finish: mock<() => void>(),
  };

  const warn = mock<(text: string) => void>();

  await mkdir(destination);

  const archive = await createStubAgentTar([
    { name: 'proj/', type: 'directory', mode: 0o750, pax: { 'IMP.total': '5' } },
    { name: 'proj/run', content: 'hello', mode: 0o755 },
    { name: 'proj/link', type: 'symlink', linkname: 'run' },
  ]);

  const extractor = createLocalExtractor(destination, progress, warn, 'IMP.total');

  await extractor.write(archive.subarray(0, 700));
  await extractor.write(archive.subarray(700));

  const refused = await extractor.end();

  expect(refused).toBe(0);
  expect(warn).not.toHaveBeenCalled();
  expect(progress.setTotal).toHaveBeenCalledExactlyOnceWith(5);
  expect(progress.add).toHaveBeenCalledExactlyOnceWith(5);

  await expect(readFile(join(destination, 'proj', 'run'), 'utf8')).resolves.toBe('hello');

  const runStats = await stat(join(destination, 'proj', 'run'));
  const projStats = await stat(join(destination, 'proj'));

  expect(runStats.mode & 0o777).toBe(0o755);
  expect(projStats.mode & 0o777).toBe(0o750);

  await expect(readlink(join(destination, 'proj', 'link'))).resolves.toBe('run');
});

test('it gives the top entry the name of a dest that is not a directory', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'renamed');

  const progress = {
    setTotal: mock<(bytes: number) => void>(),
    add: mock<(bytes: number) => void>(),
    finish: mock<() => void>(),
  };

  const archive = await createStubAgentTar([{ name: 'x.log', content: 'log' }]);

  const extractor = createLocalExtractor(
    destination,
    progress,
    mock<(text: string) => void>(),
    'IMP.total',
  );

  await extractor.write(archive);
  await extractor.end();

  await expect(readFile(destination, 'utf8')).resolves.toBe('log');
});

test('it refuses names that leave the copy and extracts the rest', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');

  const progress = {
    setTotal: mock<(bytes: number) => void>(),
    add: mock<(bytes: number) => void>(),
    finish: mock<() => void>(),
  };

  const warn = mock<(text: string) => void>();

  await mkdir(destination);

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: 'src/../escape', content: 'x' },
    { name: '/tmp/escape', content: 'x' },
    { name: 'other/escape', content: 'x' },
    { name: 'src/ok', content: 'fine' },
  ]);

  const extractor = createLocalExtractor(destination, progress, warn, 'IMP.total');

  await extractor.write(archive);

  const refused = await extractor.end();

  expect(refused).toBe(3);

  expect(warn.mock.calls).toStrictEqual([
    ['src/../escape: a name with ".."'],
    ['/tmp/escape: an absolute name'],
    ["other/escape: outside the copy's top src"],
  ]);

  await expect(readFile(join(destination, 'src', 'ok'), 'utf8')).resolves.toBe('fine');
  await expect(lstat(join(destination, 'escape'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('it refuses an entry with an empty name inside the copy', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');
  const warn = mock<(text: string) => void>();

  await mkdir(destination);

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: './', type: 'directory' },
  ]);

  const extractor = createLocalExtractor(
    destination,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    warn,
    'IMP.total',
  );

  await extractor.write(archive);

  const refused = await extractor.end();

  expect(refused).toBe(1);
  expect(warn).toHaveBeenCalledExactlyOnceWith('./: an empty name');
});

test('it refuses a file written through a symlink from the same archive', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');
  const outside = join(ctx.root, 'outside');
  const warn = mock<(text: string) => void>();

  await mkdir(destination);
  await mkdir(outside);

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: 'src/link', type: 'symlink', linkname: outside },
    { name: 'src/link/planted', content: 'x' },
  ]);

  const extractor = createLocalExtractor(
    destination,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    warn,
    'IMP.total',
  );

  await extractor.write(archive);

  const refused = await extractor.end();

  expect(refused).toBe(1);

  await expect(lstat(join(outside, 'planted'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readlink(join(destination, 'src', 'link'))).resolves.toBe(outside);
});

test('it never writes through a symlink already on this machine', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');
  const outside = join(ctx.root, 'outside');
  const warn = mock<(text: string) => void>();

  await mkdir(join(destination, 'src'), { recursive: true });
  await mkdir(outside);
  await symlink(outside, join(destination, 'src', 'sub'));

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: 'src/sub/planted', content: 'x' },
  ]);

  const extractor = createLocalExtractor(
    destination,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    warn,
    'IMP.total',
  );

  await extractor.write(archive);

  const refused = await extractor.end();

  expect(refused).toBe(1);

  expect(warn).toHaveBeenCalledExactlyOnceWith(
    `src/sub/planted: under ${join(destination, 'src', 'sub')}, which is not a directory`,
  );

  await expect(lstat(join(outside, 'planted'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('it refuses the copy when its destination is a symlink', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');
  const outside = join(ctx.root, 'outside');

  await mkdir(destination);
  await mkdir(outside);
  await symlink(outside, join(destination, 'src'));

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: 'src/planted', content: 'x' },
  ]);

  const extractor = createLocalExtractor(
    destination,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    mock<(text: string) => void>(),
    'IMP.total',
  );

  await extractor.write(archive);

  await expect(extractor.end()).rejects.toThrowWithMessage(
    Error,
    `${join(destination, 'src')} is a symlink; the copy will not go through it`,
  );

  await expect(lstat(join(outside, 'planted'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('it refuses an entry whose parent the archive never made', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');
  const warn = mock<(text: string) => void>();

  await mkdir(destination);

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: 'src/a/b', content: 'x' },
  ]);

  const extractor = createLocalExtractor(
    destination,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    warn,
    'IMP.total',
  );

  await extractor.write(archive);

  const refused = await extractor.end();

  expect(refused).toBe(1);

  expect(warn).toHaveBeenCalledExactlyOnceWith(
    `src/a/b: ${join(destination, 'src', 'a')} is missing`,
  );
});

test('it links a hard link inside the copy and drops setuid', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');

  await mkdir(destination);

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: 'src/a', content: 'same', mode: 0o6755 },
    { name: 'src/b', type: 'link', linkname: 'src/a' },
  ]);

  const extractor = createLocalExtractor(
    destination,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    mock<(text: string) => void>(),
    'IMP.total',
  );

  await extractor.write(archive);

  const refused = await extractor.end();

  expect(refused).toBe(0);

  await expect(readFile(join(destination, 'src', 'b'), 'utf8')).resolves.toBe('same');

  const linked = await stat(join(destination, 'src', 'a'));

  expect(linked.mode & 0o7777).toBe(0o755);
});

test('it refuses a hard link to a name outside the copy', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');
  const warn = mock<(text: string) => void>();

  await mkdir(destination);

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: 'src/c', type: 'link', linkname: 'etc/passwd' },
  ]);

  const extractor = createLocalExtractor(
    destination,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    warn,
    'IMP.total',
  );

  await extractor.write(archive);

  const refused = await extractor.end();

  expect(refused).toBe(1);

  expect(warn).toHaveBeenCalledExactlyOnceWith(
    'src/c: a hard link to etc/passwd, outside the copy',
  );

  await expect(lstat(join(destination, 'src', 'c'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('it refuses a hard link to a directory', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');
  const warn = mock<(text: string) => void>();

  await mkdir(destination);

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: 'src/sub/', type: 'directory' },
    { name: 'src/c', type: 'link', linkname: 'src/sub' },
  ]);

  const extractor = createLocalExtractor(
    destination,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    warn,
    'IMP.total',
  );

  await extractor.write(archive);

  const refused = await extractor.end();

  expect(refused).toBe(1);
  expect(warn).toHaveBeenCalledExactlyOnceWith('src/c: a hard link to src/sub, not a file');

  await expect(lstat(join(destination, 'src', 'c'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('it skips a device with a warning', async () => {
  const ctx = await setupTest();

  const destination = join(ctx.root, 'dest');
  const warn = mock<(text: string) => void>();

  await mkdir(destination);

  const archive = await createStubAgentTar([
    { name: 'src/', type: 'directory' },
    { name: 'src/null', type: 'character-device', devmajor: 1, devminor: 3 },
  ]);

  const extractor = createLocalExtractor(
    destination,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    warn,
    'IMP.total',
  );

  await extractor.write(archive);

  const refused = await extractor.end();

  expect(refused).toBe(0);
  expect(warn).toHaveBeenCalledExactlyOnceWith('src/null: not a file, directory or link; skipped');

  await expect(lstat(join(destination, 'src', 'null'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('it fails the copy when the imp sends an empty archive', async () => {
  const ctx = await setupTest();
  const archive = await createStubAgentTar([]);

  const extractor = createLocalExtractor(
    ctx.root,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    mock<(text: string) => void>(),
    'IMP.total',
  );

  await extractor.write(archive);

  await expect(extractor.end()).rejects.toThrowWithMessage(Error, 'the imp sent an empty archive');
});

test('it resolves a write past the extract buffer once the extract took it', async () => {
  const ctx = await setupTest();

  const progress = {
    setTotal: mock<(bytes: number) => void>(),
    add: mock<(bytes: number) => void>(),
    finish: mock<() => void>(),
  };

  const archive = await createStubAgentTar([{ name: 'big.bin', content: 'x'.repeat(1_048_576) }]);

  const extractor = createLocalExtractor(
    ctx.root,
    progress,
    mock<(text: string) => void>(),
    'IMP.total',
  );

  const written = extractor.write(archive);

  expect(Bun.peek.status(written)).toBe('pending');

  await written;

  const copied = progress.add.mock.calls.reduce((sum, [bytes]) => sum + bytes, 0);

  expect(copied).toBeGreaterThan(1_048_576 - 65_536);
});

test('it wakes a waiting write when the extract fails', async () => {
  const ctx = await setupTest();

  const archive = await createStubAgentTar([
    { name: '../big.bin', content: 'x'.repeat(1_048_576) },
  ]);

  const extractor = createLocalExtractor(
    ctx.root,
    {
      setTotal: mock<(bytes: number) => void>(),
      add: mock<(bytes: number) => void>(),
    },
    mock<(text: string) => void>(),
    'IMP.total',
  );

  await extractor.write(archive);

  await expect(extractor.end()).rejects.toThrowWithMessage(Error, 'a name with ".."');
});
