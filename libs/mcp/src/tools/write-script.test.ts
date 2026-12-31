import { expect, onTestFinished, test } from 'bun:test';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from '@zgeoff/testing';
import { WRITE_SCRIPT } from './write-script';

// This file runs the script under the host's /bin/sh; the end-to-end suite
// runs it under BusyBox and impd's default image.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-write-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directoryPath: directory };
}

test('it creates the parent directories and leaves no temp file', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, '-a b', '$(x)', 'f.txt');

  const subprocess = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', path], {
    stdin: new TextEncoder().encode('hello'),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  onTestFinished(() => {
    subprocess.kill();
  });

  const code = await subprocess.exited;

  expect(code).toBe(0);
  expect(readFileSync(path, 'utf8')).toBe('hello');
  expect(readdirSync(join(ctx.directoryPath, '-a b', '$(x)'))).toStrictEqual(['f.txt']);
});

test('it keeps the mode of a file that exists', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'f');

  writeFileSync(path, 'old');
  chmodSync(path, 0o600);

  const subprocess = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', path], {
    stdin: new TextEncoder().encode('new'),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  onTestFinished(() => {
    subprocess.kill();
  });

  const code = await subprocess.exited;

  expect(code).toBe(0);
  expect(readFileSync(path, 'utf8')).toBe('new');
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('it leaves the old file whole when a write is cut', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'f');

  writeFileSync(path, 'old content');

  const subprocess = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', path], {
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'ignore',
  });

  onTestFinished(() => {
    subprocess.kill('SIGKILL');
  });

  await subprocess.stdin.write('new');
  await subprocess.stdin.flush();

  // the script holds a part of the new content beside the old file
  await waitFor(() => {
    const parts = readdirSync(ctx.directoryPath).filter((name) => name !== 'f');

    expect(parts.map((name) => readFileSync(join(ctx.directoryPath, name), 'utf8'))).toContain(
      'new',
    );
  });

  subprocess.kill('SIGKILL');

  await subprocess.exited;

  expect(readFileSync(path, 'utf8')).toBe('old content');
});

test('it leaves no lock and no temp file when a signal stops an edit', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'f');

  writeFileSync(path, 'old content');

  // The signal comes where the script checks the file, with its lock taken. A replacement text
  // reads $$ as one $, and a function's answer stays as it is.
  const script = WRITE_SCRIPT.replace(
    'digest=$(sha256sum < "$target")',
    (check) => `kill -TERM $$; ${check}`,
  );

  const digest = new Bun.CryptoHasher('sha256').update('old content').digest('hex');

  const subprocess = Bun.spawn(['/bin/sh', '-c', script, 'sh', path, digest], {
    stdin: new TextEncoder().encode('new content'),
    stdout: 'ignore',
    stderr: 'ignore',
  });

  const code = await subprocess.exited;

  expect({ code, files: readdirSync(ctx.directoryPath) }).toStrictEqual({
    code: 143,
    files: ['f'],
  });

  expect(readFileSync(path, 'utf8')).toBe('old content');
});

test('it gives a new file the mode that the umask allows', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'f');

  const subprocess = Bun.spawn(['/bin/sh', '-c', `umask 027\n${WRITE_SCRIPT}`, 'sh', path], {
    stdin: new TextEncoder().encode('new'),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  onTestFinished(() => {
    subprocess.kill();
  });

  const code = await subprocess.exited;

  expect(code).toBe(0);
  expect(statSync(path).mode & 0o777).toBe(0o640);
});

test('it writes through a symlink whose own path and target path hold spaces', async () => {
  const ctx = setupTest();
  const target = join(ctx.directoryPath, 'real file');
  const link = join(ctx.directoryPath, 'a link');

  writeFileSync(target, 'old');
  symlinkSync(target, link);

  const subprocess = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', link], {
    stdin: new TextEncoder().encode('new'),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  onTestFinished(() => {
    subprocess.kill();
  });

  const code = await subprocess.exited;

  expect(code).toBe(0);
  expect(lstatSync(link).isSymbolicLink()).toBeTrue();
  expect(readFileSync(target, 'utf8')).toBe('new');
});

test('it writes through a symlink without replacing it', async () => {
  const ctx = setupTest();
  const target = join(ctx.directoryPath, 'real');
  const link = join(ctx.directoryPath, 'link');

  writeFileSync(target, 'old');
  symlinkSync(target, link);

  const subprocess = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', link], {
    stdin: new TextEncoder().encode('new'),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  onTestFinished(() => {
    subprocess.kill();
  });

  const code = await subprocess.exited;

  expect(code).toBe(0);
  expect(lstatSync(link).isSymbolicLink()).toBeTrue();
  expect(readFileSync(target, 'utf8')).toBe('new');
});

test('it refuses a directory and leaves it as it was', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'sub');

  mkdirSync(path);
  writeFileSync(join(path, 'keep'), 'x');

  const subprocess = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', path], {
    stdin: new TextEncoder().encode('new'),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  onTestFinished(() => {
    subprocess.kill();
  });

  const [code, stderr] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stderr).text(),
  ]);

  expect({ code, stderr }).toStrictEqual({ code: 1, stderr: `${path} is a directory\n` });
  expect(readdirSync(path)).toStrictEqual(['keep']);
});

// Content past a pipe buffer: unless the script reads it all, the agent's
// write fails with EPIPE and the refusal is lost.
test('it reads all the content of a write it refuses for a directory', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'sub');

  mkdirSync(path);

  const subprocess = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', path], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  onTestFinished(() => {
    subprocess.kill();
  });

  const written = (async () => {
    await subprocess.stdin.write(new Uint8Array(4 << 20).fill(120));
    await subprocess.stdin.end();
  })();

  const [code, stderr] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stderr).text(),
  ]);

  await expect(written).toResolve();

  expect({ code, stderr }).toStrictEqual({ code: 1, stderr: `${path} is a directory\n` });
});

test('it reads all the content of a write it refuses for a symlink it cannot resolve', async () => {
  const ctx = setupTest();
  const loop = join(ctx.directoryPath, 'loop');
  const link = join(ctx.directoryPath, 'dangling');

  symlinkSync(loop, loop);
  symlinkSync(loop, link);

  const subprocess = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', link], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  onTestFinished(() => {
    subprocess.kill();
  });

  const written = (async () => {
    await subprocess.stdin.write(new Uint8Array(4 << 20).fill(120));
    await subprocess.stdin.end();
  })();

  const [code, stderr] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stderr).text(),
  ]);

  await expect(written).toResolve();

  expect({ code, stderr }).toStrictEqual({
    code: 1,
    stderr: `cannot resolve the symlink ${link}\n`,
  });
});

test('it leaves a concurrent change in place when the file no longer matches the edit', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'notes');

  writeFileSync(path, 'newer');

  const digest = new Bun.CryptoHasher('sha256').update('before').digest('hex');

  const process = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', path, digest], {
    stdin: new TextEncoder().encode('edit'),
    stderr: 'pipe',
  });

  const code = await process.exited;

  expect(code).toBe(1);
  expect(readFileSync(path, 'utf8')).toBe('newer');
  expect(readdirSync(ctx.directoryPath)).toStrictEqual(['notes']);
});

test('it refuses a second edit while another edit owns the same target', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'notes');

  writeFileSync(path, 'before');

  const key = new Bun.CryptoHasher('sha256').update('notes\n').digest('hex');

  mkdirSync(join(ctx.directoryPath, `.imp-edit-${key}`));

  const digest = new Bun.CryptoHasher('sha256').update('before').digest('hex');

  const process = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', path, digest], {
    stdin: new TextEncoder().encode('second'),
    stderr: 'pipe',
  });

  const code = await process.exited;

  expect(code).toBe(1);
  expect(readFileSync(path, 'utf8')).toBe('before');
});

test('it edits a file whose name fills the filename limit', async () => {
  const ctx = setupTest();
  const path = join(ctx.directoryPath, 'a'.repeat(255));

  writeFileSync(path, 'before');

  const digest = new Bun.CryptoHasher('sha256').update('before').digest('hex');

  const process = Bun.spawn(['/bin/sh', '-c', WRITE_SCRIPT, 'sh', path, digest], {
    stdin: new TextEncoder().encode('after'),
    stderr: 'pipe',
  });

  const code = await process.exited;

  expect(code).toBe(0);
  expect(readFileSync(path, 'utf8')).toBe('after');
});
