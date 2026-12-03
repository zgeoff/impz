import { expect, onTestFinished, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubShellScript } from '@impz/scripts/test-utils/create-stub-shell-script';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

// make-vmlinux.sh reads its config inputs beside itself, so each test runs a
// copy of it in a temp kernel folder, with make and the source tree's
// merge_config.sh stubbed to record their argv and the build metadata.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-make-vmlinux-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const kernel = join(directory, 'kernel');
  const source = join(directory, 'linux-6.1.999');
  const stubs = join(directory, 'stubs');

  mkdirSync(kernel);
  mkdirSync(join(source, 'scripts', 'kconfig'), { recursive: true });

  copyFileSync(
    new URL('make-vmlinux.sh', import.meta.url).pathname,
    join(kernel, 'make-vmlinux.sh'),
  );

  createStubBin(stubs, 'make', {
    recordEnv: [
      'KBUILD_BUILD_TIMESTAMP',
      'KBUILD_BUILD_USER',
      'KBUILD_BUILD_HOST',
      'KBUILD_BUILD_VERSION',
    ],
  });

  createStubShellScript(
    stubs,
    'merge_config',
    { recordEnv: ['KCONFIG_CONFIG', 'PWD'] },
    join(source, 'scripts', 'kconfig'),
  );

  return {
    kernel,
    source,
    obj: join(directory, 'obj'),
    out: join(directory, 'out'),
    stubs,
    path: `${stubs}:${process.env['PATH'] ?? ''}`,
    script: join(kernel, 'make-vmlinux.sh'),
  };
}

test('it merges the config, builds vmlinux with fixed build metadata, and copies vmlinux and the config out', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.kernel, 'config-base'), 'CONFIG_PRINTK=y\n');

  writeFileSync(
    join(ctx.kernel, 'docker.fragment'),
    '# netfilter\nCONFIG_NF_TABLES=y\nCONFIG_VETH=y\n# CONFIG_MODULES is not set\n',
  );

  // the object tree a previous run left, which the stubbed make leaves alone
  mkdirSync(ctx.obj);

  writeFileSync(
    join(ctx.obj, '.config'),
    'CONFIG_PRINTK=y\nCONFIG_NF_TABLES=y\nCONFIG_VETH=y\n# CONFIG_MODULES is not set\n',
  );

  writeFileSync(join(ctx.obj, 'vmlinux'), 'ELF');

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });

  expect(formatStubCalls(readStubCalls(ctx.stubs)).split('\n')).toStrictEqual([
    `merge_config -m -O ${ctx.obj} ${ctx.kernel}/config-base ${ctx.kernel}/docker.fragment`,
    `  KCONFIG_CONFIG=${ctx.obj}/.config PWD=${ctx.source}`,
    `make O=${ctx.obj} olddefconfig`,
    '  KBUILD_BUILD_TIMESTAMP=1970-01-01 00:00:00 UTC KBUILD_BUILD_USER=imp KBUILD_BUILD_HOST=imp KBUILD_BUILD_VERSION=1',
    `make O=${ctx.obj} -j5 vmlinux`,
    '  KBUILD_BUILD_TIMESTAMP=1970-01-01 00:00:00 UTC KBUILD_BUILD_USER=imp KBUILD_BUILD_HOST=imp KBUILD_BUILD_VERSION=1',
    '',
  ]);

  expect(readFileSync(join(ctx.out, 'vmlinux'), 'utf8')).toBe('ELF');

  expect(readFileSync(join(ctx.out, 'config'), 'utf8')).toBe(
    'CONFIG_PRINTK=y\nCONFIG_NF_TABLES=y\nCONFIG_VETH=y\n# CONFIG_MODULES is not set\n',
  );
});

test('it fails naming each fragment symbol that the final config lacks or sets otherwise', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.kernel, 'config-base'), 'CONFIG_PRINTK=y\n');

  writeFileSync(
    join(ctx.kernel, 'docker.fragment'),
    'CONFIG_NF_TABLES=y\nCONFIG_VETH=m\nCONFIG_CMDLINE="console=ttyS0"\n',
  );

  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), 'CONFIG_PRINTK=y\nCONFIG_NF_TABLES=y\nCONFIG_VETH=y\n');
  writeFileSync(join(ctx.obj, 'vmlinux'), 'ELF');

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: [
      'make-vmlinux: CONFIG_VETH=m not in final config',
      'make-vmlinux: CONFIG_CMDLINE="console=ttyS0" not in final config',
      '',
    ].join('\n'),
  });

  expect(readFileSync(join(ctx.out, 'config'), 'utf8')).toBe(
    'CONFIG_PRINTK=y\nCONFIG_NF_TABLES=y\nCONFIG_VETH=y\n',
  );
});

test('it stops at the first make that fails and copies nothing out', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.kernel, 'config-base'), 'CONFIG_PRINTK=y\n');
  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_NF_TABLES=y\n');
  createStubBin(ctx.stubs, 'make', { script: '#!/bin/bash\nexit 2' });

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({ exitCode: 2, stdout: '', stderr: '' });

  expect(formatStubCalls(readStubCalls(ctx.stubs)).split('\n')).toStrictEqual([
    `merge_config -m -O ${ctx.obj} ${ctx.kernel}/config-base ${ctx.kernel}/docker.fragment`,
    `  KCONFIG_CONFIG=${ctx.obj}/.config PWD=${ctx.source}`,
    `make O=${ctx.obj} olddefconfig`,
    '',
  ]);

  expect(existsSync(join(ctx.out, 'vmlinux'))).toBeFalse();
});

test('it builds with one job per processor when JOBS is unset', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.kernel, 'config-base'), 'CONFIG_PRINTK=y\n');
  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_NF_TABLES=y\n');
  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), 'CONFIG_PRINTK=y\nCONFIG_NF_TABLES=y\n');
  writeFileSync(join(ctx.obj, 'vmlinux'), 'ELF');
  createStubBin(ctx.stubs, 'make');
  createStubBin(ctx.stubs, 'nproc', { script: '#!/bin/bash\necho 3' });

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });

  expect(formatStubCalls(readStubCalls(ctx.stubs)).split('\n')).toStrictEqual([
    'nproc ',
    `merge_config -m -O ${ctx.obj} ${ctx.kernel}/config-base ${ctx.kernel}/docker.fragment`,
    `  KCONFIG_CONFIG=${ctx.obj}/.config PWD=${ctx.source}`,
    `make O=${ctx.obj} olddefconfig`,
    `make O=${ctx.obj} -j3 vmlinux`,
    '',
  ]);
});

test('it refuses to run without the source, object and output folders', () => {
  const ctx = setupTest();
  const result = Bun.spawnSync([ctx.script], { env: { PATH: ctx.path, JOBS: '5' } });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toEndWith(': $1: unbound variable\n');
  expect(formatStubCalls(readStubCalls(ctx.stubs))).toBe('');
});

test('it builds an uncompressed arm64 Image from config-base-arm64 for the arm64 architecture', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.kernel, 'config-base'), 'CONFIG_X86=y\n');
  writeFileSync(join(ctx.kernel, 'config-base-arm64'), 'CONFIG_ARM64=y\n');
  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_VETH=y\n');
  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), 'CONFIG_ARM64=y\nCONFIG_VETH=y\n');
  mkdirSync(join(ctx.obj, 'arch', 'arm64', 'boot'), { recursive: true });
  writeFileSync(join(ctx.obj, 'arch', 'arm64', 'boot', 'Image'), 'ARMd');

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out, 'arm64'], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });

  expect(formatStubCalls(readStubCalls(ctx.stubs)).split('\n')).toStrictEqual([
    `merge_config -m -O ${ctx.obj} ${ctx.kernel}/config-base-arm64 ${ctx.kernel}/docker.fragment`,
    `  KCONFIG_CONFIG=${ctx.obj}/.config PWD=${ctx.source}`,
    `make O=${ctx.obj} olddefconfig`,
    '  KBUILD_BUILD_TIMESTAMP=1970-01-01 00:00:00 UTC KBUILD_BUILD_USER=imp KBUILD_BUILD_HOST=imp KBUILD_BUILD_VERSION=1',
    `make O=${ctx.obj} -j5 Image`,
    '  KBUILD_BUILD_TIMESTAMP=1970-01-01 00:00:00 UTC KBUILD_BUILD_USER=imp KBUILD_BUILD_HOST=imp KBUILD_BUILD_VERSION=1',
    '',
  ]);

  expect(readFileSync(join(ctx.out, 'arm64', 'Image'), 'utf8')).toBe('ARMd');

  expect(readFileSync(join(ctx.out, 'arm64', 'config'), 'utf8')).toBe(
    'CONFIG_ARM64=y\nCONFIG_VETH=y\n',
  );

  expect(existsSync(join(ctx.out, 'vmlinux'))).toBeFalse();
});

test('it names an architecture it does not know and builds nothing', () => {
  const ctx = setupTest();

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out, 'riscv64'], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 2,
    stdout: '',
    stderr: 'make-vmlinux: unknown architecture riscv64, want x86_64 or arm64\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.stubs))).toBe('');
});

test('it fails naming a base config setting that olddefconfig dropped, before the long build', () => {
  const ctx = setupTest();

  writeFileSync(
    join(ctx.kernel, 'config-base'),
    'CONFIG_PRINTK=y\nCONFIG_SYSGENID=y\nCONFIG_VIRTIO_MMIO=y\n',
  );

  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_VETH=y\n');
  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), 'CONFIG_PRINTK=y\nCONFIG_VETH=y\n');

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: [
      'make-vmlinux: CONFIG_SYSGENID=y not in final config',
      'make-vmlinux: CONFIG_VIRTIO_MMIO=y not in final config',
      '',
    ].join('\n'),
  });

  expect(formatStubCalls(readStubCalls(ctx.stubs)).split('\n')).toStrictEqual([
    `merge_config -m -O ${ctx.obj} ${ctx.kernel}/config-base ${ctx.kernel}/docker.fragment`,
    `  KCONFIG_CONFIG=${ctx.obj}/.config PWD=${ctx.source}`,
    `make O=${ctx.obj} olddefconfig`,
    '  KBUILD_BUILD_TIMESTAMP=1970-01-01 00:00:00 UTC KBUILD_BUILD_USER=imp KBUILD_BUILD_HOST=imp KBUILD_BUILD_VERSION=1',
    '',
  ]);
});

test.each([
  {
    name: 'a disabled base setting that the final config lacks or enables',
    base: '# CONFIG_MODULES is not set\n# CONFIG_DEBUG_INFO is not set\nCONFIG_PRINTK=y\n',
    final: 'CONFIG_PRINTK=y\nCONFIG_DEBUG_INFO=y\nCONFIG_VETH=y\n',
    stderr: [
      'make-vmlinux: # CONFIG_MODULES is not set not in final config',
      'make-vmlinux: # CONFIG_DEBUG_INFO is not set not in final config',
      '',
    ].join('\n'),
  },
  {
    name: 'a base value that the final config only matches as a pattern',
    base: 'CONFIG_TEST="a.b"\n',
    final: 'CONFIG_TEST="axb"\nCONFIG_VETH=y\n',
    stderr: 'make-vmlinux: CONFIG_TEST="a.b" not in final config\n',
  },
])('it fails on $name', (row) => {
  const ctx = setupTest();

  writeFileSync(join(ctx.kernel, 'config-base'), row.base);
  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_VETH=y\n');
  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), row.final);

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: row.stderr,
  });
});

test('it accepts a base setting that the fragment overrides', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.kernel, 'config-base'), '# CONFIG_VETH is not set\nCONFIG_PRINTK=y\n');
  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_VETH=y\n');
  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), 'CONFIG_PRINTK=y\nCONFIG_VETH=y\n');
  writeFileSync(join(ctx.obj, 'vmlinux'), 'ELF');

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '',
  });
});

test('it accepts a base setting that base-drops-ok names, and still fails a fragment setting that drops', () => {
  const ctx = setupTest();

  writeFileSync(
    join(ctx.kernel, 'base-drops-ok'),
    '# reason comments and blank lines are skipped\n\nSYSGENID  # Amazon Linux patch\nVETH # listed, yet a fragment symbol\n',
  );

  writeFileSync(join(ctx.kernel, 'config-base'), 'CONFIG_PRINTK=y\nCONFIG_SYSGENID=y\n');
  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_VETH=y\n');
  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), 'CONFIG_PRINTK=y\n');

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'make-vmlinux: CONFIG_VETH=y not in final config\n',
  });
});

test('it names a base setting that base-drops-ok only matches as a prefix', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.kernel, 'base-drops-ok'), 'SYSGENID\n');
  writeFileSync(join(ctx.kernel, 'config-base'), 'CONFIG_SYSGENID_EXTRA=y\n');
  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_VETH=y\n');
  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), 'CONFIG_VETH=y\n');

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'make-vmlinux: CONFIG_SYSGENID_EXTRA=y not in final config\n',
  });
});

test('it accepts a base setting that the last line of an unterminated base-drops-ok names', () => {
  const ctx = setupTest();

  writeFileSync(
    join(ctx.kernel, 'base-drops-ok'),
    'GCC_VERSION  # toolchain\nSTACK_VALIDATION  # arm64 tree',
  );

  writeFileSync(join(ctx.kernel, 'config-base'), 'CONFIG_PRINTK=y\nCONFIG_STACK_VALIDATION=y\n');
  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_VETH=y\n');
  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), 'CONFIG_PRINTK=y\nCONFIG_VETH=y\n');
  writeFileSync(join(ctx.obj, 'vmlinux'), 'ELF');

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '',
  });
});

test('it names a dropped setting on the last line of an unterminated base config', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.kernel, 'config-base'), 'CONFIG_PRINTK=y\nCONFIG_LAST=y');
  writeFileSync(join(ctx.kernel, 'docker.fragment'), 'CONFIG_VETH=y');
  mkdirSync(ctx.obj);
  writeFileSync(join(ctx.obj, '.config'), 'CONFIG_PRINTK=y\nCONFIG_VETH=y\n');

  const result = Bun.spawnSync([ctx.script, ctx.source, ctx.obj, ctx.out], {
    env: { PATH: ctx.path, JOBS: '5' },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'make-vmlinux: CONFIG_LAST=y not in final config\n',
  });
});

test('it reads a base-drops-ok that lists exact symbols, each with its reason, and none from docker.fragment', () => {
  const allowlist = readFileSync(new URL('base-drops-ok', import.meta.url).pathname, 'utf8');
  const fragment = readFileSync(new URL('docker.fragment', import.meta.url).pathname, 'utf8');

  const entries = allowlist
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'));

  const fragmentSymbols = new Set(
    [...fragment.matchAll(/CONFIG_(?<symbol>[A-Za-z0-9_]+)/gu)].map(
      (match) => match.groups?.['symbol'],
    ),
  );

  expect(entries.filter((line) => !/^[A-Z0-9_]+ +# \S/u.test(line))).toStrictEqual([]);

  expect(
    entries.map((line) => line.split(/\s/u)[0]).filter((symbol) => fragmentSymbols.has(symbol)),
  ).toStrictEqual([]);
});

test('it finds every file it reads beside itself in the kernel stage of the host image', () => {
  const dockerfile = readFileSync(new URL('../host/Dockerfile', import.meta.url).pathname, 'utf8');

  const copies = dockerfile
    .split('\n')
    .filter((line) => line.startsWith('COPY kernel/config-base '))
    .flatMap((line) => line.split(' ').slice(1, -1));

  expect(copies).toIncludeAllMembers([
    'kernel/config-base',
    'kernel/config-base-arm64',
    'kernel/base-drops-ok',
    'kernel/docker.fragment',
    'kernel/make-vmlinux.sh',
  ]);
});
