import { expect, onTestFinished, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

async function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-install-e2fsprogs-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const runnerTemp = join(directory, 'temp');
  const githubPath = join(directory, 'path');
  const release = join(directory, 'release', 'e2fsprogs-1.47.2');
  const archive = join(directory, 'e2fsprogs-1.47.2.tar.xz');
  const bin = join(directory, 'bin');

  mkdirSync(runnerTemp);
  mkdirSync(release, { recursive: true });
  mkdirSync(bin);
  writeFileSync(githubPath, '');

  // a source tree whose configure takes --prefix and whose make installs a mke2fs that prints a
  // version
  writeFileSync(
    join(release, 'configure'),
    String.raw`#!/bin/sh
for argument in "$@"; do
  case "$argument" in --prefix=*) prefix=$(echo "$argument" | sed 's/--prefix=//') ;; esac
done
printf 'all:\n\t@true\ninstall:\n\tmkdir -p %s/sbin\n\tprintf "#!/bin/sh\\\\necho mke2fs stub\\\\n" > %s/sbin/mke2fs\n\tchmod +x %s/sbin/mke2fs\n' "$prefix" "$prefix" "$prefix" > Makefile
`,
    { mode: 0o755 },
  );

  await $`tar -cJf ${archive} -C ${join(directory, 'release')} e2fsprogs-1.47.2`.quiet();

  // a curl that copies the archive to the --output it is given and records its URL
  const calls = join(directory, 'curl-calls');

  writeFileSync(
    join(bin, 'curl'),
    [
      '#!/bin/sh',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in --output) output="$2"; shift ;; http*) url="$1" ;; esac',
      '  shift',
      'done',
      `printf '%s\\n' "$url" >> ${calls}`,
      `cp ${archive} "$output"`,
      '',
    ].join('\n'),
  );

  chmodSync(join(bin, 'curl'), 0o755);

  const install = (sum: string) =>
    $`bun ${join(import.meta.dir, 'install-e2fsprogs.ts')}`
      .env({
        ...process.env,
        PATH: `${bin}:${process.env['PATH'] ?? ''}`,
        E2FSPROGS_VERSION: '1.47.2',
        E2FSPROGS_SHA256: sum,
        RUNNER_TEMP: runnerTemp,
        GITHUB_PATH: githubPath,
      })
      .nothrow()
      .quiet();

  return {
    runnerTemp,
    githubPath,
    calls,
    bin,
    archive,
    install,
    archiveSum: () => new Bun.CryptoHasher('sha256').update(readFileSync(archive)).digest('hex'),
  };
}

test('it builds the release from the source of kernel.org and puts its tools on the PATH', async () => {
  const ctx = await setupTest();
  const result = await ctx.install(ctx.archiveSum());

  expect({
    exitCode: result.exitCode,
    urls: readFileSync(ctx.calls, 'utf8'),
    path: readFileSync(ctx.githubPath, 'utf8'),
    installed: existsSync(join(ctx.runnerTemp, 'e2fsprogs', 'sbin', 'mke2fs')),
  }).toStrictEqual({
    exitCode: 0,
    urls: 'https://mirrors.edge.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz\n',
    path: `${join(ctx.runnerTemp, 'e2fsprogs', 'sbin')}\n${join(ctx.runnerTemp, 'e2fsprogs', 'bin')}\n`,
    installed: true,
  });
});

test('it installs nothing from a download whose sum differs from the pinned one', async () => {
  const ctx = await setupTest();
  const result = await ctx.install('0'.repeat(64));

  expect({
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    path: readFileSync(ctx.githubPath, 'utf8'),
  }).toStrictEqual({
    exitCode: 1,
    stderr:
      `e2fsprogs 1.47.2 from https://mirrors.edge.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz has sha256 ${ctx.archiveSum()}, want ${'0'.repeat(64)}\n` +
      `e2fsprogs 1.47.2 from https://cdn.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz has sha256 ${ctx.archiveSum()}, want ${'0'.repeat(64)}\n`,
    path: '',
  });
});

test('it downloads the release from the second host when the first fails', async () => {
  const ctx = await setupTest();

  writeFileSync(
    join(ctx.bin, 'curl'),
    [
      '#!/bin/sh',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in --output) output="$2"; shift ;; http*) url="$1" ;; esac',
      '  shift',
      'done',
      `printf '%s\\n' "$url" >> ${ctx.calls}`,
      'case "$url" in https://mirrors.edge.kernel.org/*) exit 28 ;; esac',
      `cp ${ctx.archive} "$output"`,
      '',
    ].join('\n'),
  );

  const result = await ctx.install(ctx.archiveSum());

  expect({
    exitCode: result.exitCode,
    urls: readFileSync(ctx.calls, 'utf8'),
    installed: existsSync(join(ctx.runnerTemp, 'e2fsprogs', 'sbin', 'mke2fs')),
  }).toStrictEqual({
    exitCode: 0,
    urls:
      'https://mirrors.edge.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz\n' +
      'https://cdn.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz\n',
    installed: true,
  });
});

test('it installs nothing when every host fails', async () => {
  const ctx = await setupTest();

  writeFileSync(
    join(ctx.bin, 'curl'),
    [
      '#!/bin/sh',
      'for argument in "$@"; do case "$argument" in http*) url="$argument" ;; esac; done',
      `printf '%s\\n' "$url" >> ${ctx.calls}`,
      'exit 28',
      '',
    ].join('\n'),
  );

  const result = await ctx.install(ctx.archiveSum());

  expect({
    exitCode: result.exitCode,
    urls: readFileSync(ctx.calls, 'utf8'),
    path: readFileSync(ctx.githubPath, 'utf8'),
  }).toStrictEqual({
    exitCode: 1,
    urls:
      'https://mirrors.edge.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz\n' +
      'https://cdn.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz\n',
    path: '',
  });
});

test('it downloads the release from the second host when the first serves another file', async () => {
  const ctx = await setupTest();

  writeFileSync(
    join(ctx.bin, 'curl'),
    [
      '#!/bin/sh',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in --output) output="$2"; shift ;; http*) url="$1" ;; esac',
      '  shift',
      'done',
      `printf '%s\\n' "$url" >> ${ctx.calls}`,
      'case "$url" in https://mirrors.edge.kernel.org/*) echo "503 Service Unavailable" > "$output"; exit 0 ;; esac',
      `cp ${ctx.archive} "$output"`,
      '',
    ].join('\n'),
  );

  const result = await ctx.install(ctx.archiveSum());

  expect({
    exitCode: result.exitCode,
    urls: readFileSync(ctx.calls, 'utf8'),
    installed: existsSync(join(ctx.runnerTemp, 'e2fsprogs', 'sbin', 'mke2fs')),
  }).toStrictEqual({
    exitCode: 0,
    urls:
      'https://mirrors.edge.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz\n' +
      'https://cdn.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz\n',
    installed: true,
  });
});
