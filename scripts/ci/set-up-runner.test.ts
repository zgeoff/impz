import { expect, onTestFinished, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { $ } from 'bun';
import { buildStubSudo } from '../src/test-utils/build-stub-sudo';

// The script reads host/Dockerfile and deploy/zfs-pool.json in the tree around it, so each test
// runs a copy of it in a tree of its own, whose Dockerfile pins a runtime base that no real
// Dockerfile has. formatRuntimeLine writes the runtime stage's FROM line for that image.
function setupTest(options: { formatRuntimeLine?: (image: string) => string } = {}) {
  const runtimeImage = `mirror.gcr.io/library/debian:99.1-slim@sha256:${'a'.repeat(64)}`;

  const runtimeLine = (options.formatRuntimeLine ?? ((image) => `FROM ${image} AS runtime`))(
    runtimeImage,
  );

  const directory = mkdtempSync(join(tmpdir(), 'imp-set-up-runner-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  // PATH holds only the stand-ins' folder, so the host's own podman or modinfo never answers in
  // their place.
  createStubBin(directory, 'sudo', { script: buildStubSudo(), recordStdin: true });

  const tree = join(directory, 'tree');
  const repo = join(import.meta.dir, '../..');

  mkdirSync(join(tree, 'scripts', 'ci'), { recursive: true });
  mkdirSync(join(tree, 'host'));

  copyFileSync(
    join(import.meta.dir, 'set-up-runner.ts'),
    join(tree, 'scripts', 'ci', 'set-up-runner.ts'),
  );

  copyFileSync(
    join(import.meta.dir, 'retry-rate-limited.sh'),
    join(tree, 'scripts', 'ci', 'retry-rate-limited.sh'),
  );

  // The registry retry wrapper runs these on every pull. They come after the stand-ins on PATH, so
  // a stand-in still answers in their place.
  const tools = join(directory, 'tools');

  mkdirSync(tools);

  for (const name of ['mktemp', 'tee', 'rm']) {
    symlinkSync(Bun.which(name) ?? `/usr/bin/${name}`, join(tools, name));
  }

  symlinkSync(join(repo, 'scripts', 'lib'), join(tree, 'scripts', 'lib'));
  symlinkSync(join(repo, 'scripts', 'node_modules'), join(tree, 'scripts', 'node_modules'));
  symlinkSync(join(repo, 'node_modules'), join(tree, 'node_modules'));
  symlinkSync(join(repo, 'deploy'), join(tree, 'deploy'));
  writeFileSync(join(tree, 'host', 'Dockerfile'), `FROM scratch AS bun\n\n${runtimeLine}\n`);

  return {
    directoryPath: directory,
    searchPath: `${directory}:${tools}`,
    scriptPath: join(tree, 'scripts', 'ci', 'set-up-runner.ts'),
    runtimeImage,
  };
}

test('it hands the cpu controller down to the containers, and shows what one gets', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'grep', { script: '#!/bin/bash\nexit 1' });
  createStubBin(ctx.directoryPath, 'docker');

  const result = await $`${process.execPath} ${ctx.scriptPath} share-cpu`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'grep -qw cpu /sys/fs/cgroup/cgroup.subtree_control',
      'sudo tee /sys/fs/cgroup/cgroup.subtree_control',
      '< +cpu',
      'grep -qw cpu /sys/fs/cgroup/system.slice/cgroup.subtree_control',
      'sudo tee /sys/fs/cgroup/system.slice/cgroup.subtree_control',
      '< +cpu',
      `docker pull --quiet ${ctx.runtimeImage}`,
      `docker run --rm --cgroupns=private ${ctx.runtimeImage} cat /sys/fs/cgroup/cgroup.controllers`,
      '',
    ].join('\n'),
  );
});

test('it finds the runtime stage when its FROM line is indented or spaced out', async () => {
  const ctx = setupTest({
    formatRuntimeLine: (image) => `  FROM\t${image}   AS runtime `,
  });

  createStubBin(ctx.directoryPath, 'grep');
  createStubBin(ctx.directoryPath, 'docker');

  const result = await $`${process.execPath} ${ctx.scriptPath} share-cpu`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toEndWith(
    [
      `docker pull --quiet ${ctx.runtimeImage}`,
      `docker run --rm --cgroupns=private ${ctx.runtimeImage} cat /sys/fs/cgroup/cgroup.controllers`,
      '',
    ].join('\n'),
  );
});

test('it fails, and runs no container, when host/Dockerfile has no runtime stage', async () => {
  const ctx = setupTest({ formatRuntimeLine: (image) => `FROM ${image} AS base` });

  createStubBin(ctx.directoryPath, 'grep');
  createStubBin(ctx.directoryPath, 'docker');

  const result = await $`${process.execPath} ${ctx.scriptPath} share-cpu`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: expect.stringContaining('host/Dockerfile names its runtime stage'),
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).not.toInclude('docker');
});

test("it probes on host/Dockerfile's runtime base, which is pinned on mirror.gcr.io", () => {
  const dockerfile = readFileSync(join(import.meta.dir, '../../host/Dockerfile'), 'utf8');

  expect(dockerfile).toMatch(
    /^[ \t]*FROM[ \t]+mirror\.gcr\.io\/library\/debian:\S+@sha256:[0-9a-f]{64}[ \t]+AS[ \t]+runtime[ \t]*$/imu,
  );
});

test('it fails, and runs no container, when the pull of the probe image is refused', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'grep');

  createStubBin(ctx.directoryPath, 'docker', {
    script:
      '#!/bin/bash\nif [ "$1" = pull ]; then echo "toomanyrequests: You have reached your unauthenticated pull rate limit" >&2; exit 1; fi',
  });

  // one run, so the refusal outlasts the retries without waiting them out
  const result = await $`${process.execPath} ${ctx.scriptPath} share-cpu`
    .env({ PATH: ctx.searchPath, RETRY_ATTEMPTS: '1' })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: expect.stringContaining('toomanyrequests'),
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).not.toInclude('docker run');
});

test('it pulls the probe image again after a rate-limited pull, then probes', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'grep');
  createStubBin(ctx.directoryPath, 'sleep');

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      { args: ['pull'], exitCode: 1, stderr: 'toomanyrequests: rate limit\n' },
      { args: ['pull'] },
      { args: ['run'] },
    ],
  });

  const result = await $`${process.execPath} ${ctx.scriptPath} share-cpu`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    calls: readStubCalls(ctx.directoryPath)
      .filter((call) => call.name !== 'grep')
      .map((call) => `${call.name} ${call.argv.join(' ')}`),
  }).toStrictEqual({
    exitCode: 0,
    calls: [
      `docker pull --quiet ${ctx.runtimeImage}`,
      'sleep 30',
      `docker pull --quiet ${ctx.runtimeImage}`,
      `docker run --rm --cgroupns=private ${ctx.runtimeImage} cat /sys/fs/cgroup/cgroup.controllers`,
    ],
  });
});

test('it writes nothing to a cgroup that hands the cpu controller down already', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'grep');
  createStubBin(ctx.directoryPath, 'docker');

  const result = await $`${process.execPath} ${ctx.scriptPath} share-cpu`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);
  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).not.toInclude('sudo tee');
});

test('it logs the refused write and still shows what a container gets, when the kernel refuses the cpu controller', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'sudo', {
    script: buildStubSudo({
      refusedTees: ['/sys/fs/cgroup/system.slice/cgroup.subtree_control'],
    }),
    recordStdin: true,
  });

  createStubBin(ctx.directoryPath, 'grep', { script: '#!/bin/bash\nexit 1' });
  createStubBin(ctx.directoryPath, 'docker');

  const result = await $`${process.execPath} ${ctx.scriptPath} share-cpu`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: 'tee: /sys/fs/cgroup/system.slice/cgroup.subtree_control: Invalid argument\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toInclude(
    'docker run --rm --cgroupns=private',
  );
});

test('it lets the error of a refused write reach the log', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'sudo', {
    script: '#!/bin/bash\necho "tee: write error: Invalid argument" >&2\nexit 1',
  });

  createStubBin(ctx.directoryPath, 'uname');

  const result = await $`${process.execPath} ${ctx.scriptPath} turn-on-ksm`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toStartWith('tee: write error: Invalid argument\n');
});

test('it turns KSM on with a high scan rate', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'uname', { script: '#!/bin/bash\necho 6.17.0-1010-azure' });
  createStubBin(ctx.directoryPath, 'grep');

  const result = await $`${process.execPath} ${ctx.scriptPath} turn-on-ksm`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'uname -r',
      'sudo tee /sys/kernel/mm/ksm/use_zero_pages',
      '< 1',
      'sudo tee /sys/kernel/mm/ksm/pages_to_scan',
      '< 1000',
      'sudo tee /sys/kernel/mm/ksm/run',
      '< 1',
      'grep -H . /sys/kernel/mm/ksm/run /sys/kernel/mm/ksm/pages_to_scan /sys/kernel/mm/ksm/use_zero_pages',
      '',
    ].join('\n'),
  );
});

test('it fails when the kernel refuses to turn KSM on', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'sudo', {
    script: buildStubSudo({ refusedTees: ['/sys/kernel/mm/ksm/run'] }),
    recordStdin: true,
  });

  createStubBin(ctx.directoryPath, 'uname');
  createStubBin(ctx.directoryPath, 'grep');

  const result = await $`${process.execPath} ${ctx.scriptPath} turn-on-ksm`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(1);
});

test('it reserves 1 GiB of huge pages, and shows the pool and the userfaultfd device', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'grep', {
    script: '#!/bin/bash\necho "HugePages_Total:     512"',
  });

  createStubBin(ctx.directoryPath, 'stat');

  const result = await $`${process.execPath} ${ctx.scriptPath} reserve-huge-pages`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: 'HugePages_Total:     512\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'sudo tee /proc/sys/vm/nr_hugepages',
      '< 512',
      'grep -E ^HugePages_(Total|Free): /proc/meminfo',
      'stat -c %A %U %G %n /dev/userfaultfd',
      '',
    ].join('\n'),
  );
});

test('it reserves the number of huge pages it is given', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'grep');
  createStubBin(ctx.directoryPath, 'stat');

  const result = await $`${process.execPath} ${ctx.scriptPath} reserve-huge-pages 3072`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toStartWith(
    'sudo tee /proc/sys/vm/nr_hugepages\n< 3072\n',
  );
});

test('it names the e2e registry in /etc/hosts, after the entries there', async () => {
  const ctx = setupTest();

  const result = await $`${process.execPath} ${ctx.scriptPath} name-e2e-registry`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    'sudo tee -a /etc/hosts\n< 10.200.0.1 imp-e2e-registry.test\n',
  );
});

test('it installs ZFS from the kernel modules that the runner has, with the ARC capped', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'modinfo');

  const result = await $`${process.execPath} ${ctx.scriptPath} install-zfs 1073741824`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update',
      'sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y --no-install-recommends zfsutils-linux',
      'modinfo zfs',
      'sudo modprobe zfs zfs_arc_max=1073741824',
      'sudo tee /sys/module/zfs/parameters/zfs_arc_max',
      '< 1073741824',
      'sudo zfs version',
      '',
    ].join('\n'),
  );
});

test("it installs the kernel's extra modules when the runner lacks the zfs module, and leaves the ARC alone", async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'modinfo', { script: '#!/bin/bash\nexit 1' });
  createStubBin(ctx.directoryPath, 'uname', { script: '#!/bin/bash\necho 6.17.0-1010-azure' });

  const result = await $`${process.execPath} ${ctx.scriptPath} install-zfs`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update',
      'sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y --no-install-recommends zfsutils-linux',
      'modinfo zfs',
      'uname -r',
      'sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y --no-install-recommends linux-modules-extra-6.17.0-1010-azure',
      'sudo modprobe zfs',
      'sudo zfs version',
      '',
    ].join('\n'),
  );
});

test('it installs Podman on a runner without it', async () => {
  const ctx = setupTest();

  const result = await $`${process.execPath} ${ctx.scriptPath} install-podman`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update',
      'sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y --no-install-recommends podman catatonit netavark aardvark-dns',
      'sudo podman --version',
      '',
    ].join('\n'),
  );
});

test('it keeps the Podman that the runner has', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman');

  const result = await $`${process.execPath} ${ctx.scriptPath} install-podman`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);
  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('sudo podman --version\n');
});

test('it opens KVM to the nix builders through a udev rule', async () => {
  const ctx = setupTest();

  const result = await $`${process.execPath} ${ctx.scriptPath} open-kvm-to-builders`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'sudo tee /etc/udev/rules.d/99-kvm.rules',
      '< KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"',
      'sudo udevadm control --reload-rules',
      'sudo udevadm trigger --name-match=kvm',
      '',
    ].join('\n'),
  );
});

test('it removes the toolchains the e2e jobs never use, and shows the free disk before and after', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'df');

  const result = await $`${process.execPath} ${ctx.scriptPath} free-disk`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'df -h /',
      'sudo rm -rf /usr/local/lib/android /usr/share/dotnet /opt/ghc /usr/local/.ghcup /opt/hostedtoolcache/CodeQL',
      'df -h /',
      '',
    ].join('\n'),
  );
});

test('it refuses a task it does not know, with its usage', async () => {
  const ctx = setupTest();

  const result = await $`${process.execPath} ${ctx.scriptPath} install-docker`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 2,
    stderr:
      'usage: set-up-runner.ts <share-cpu|turn-on-ksm|reserve-huge-pages|name-e2e-registry|install-zfs|create-zfs-pool|install-podman|open-kvm-to-builders|free-disk>\n',
  });
});

test("it creates a pool in a sparse file with deploy's properties, and points impd at its dataset", async () => {
  const ctx = setupTest();
  const githubEnv = join(ctx.directoryPath, 'env');

  writeFileSync(githubEnv, '');

  const result =
    await $`${process.execPath} ${ctx.scriptPath} create-zfs-pool benchpool /mnt/bench.img 60`
      .env({ PATH: ctx.searchPath, GITHUB_ENV: githubEnv })
      .nothrow()
      .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'sudo truncate -s 60G /mnt/bench.img',
      'sudo zpool create -o ashift=12 -O compression=lz4 -O atime=off -O xattr=sa -O mountpoint=none benchpool /mnt/bench.img',
      'sudo zfs create -o mountpoint=legacy benchpool/imp',
      '',
    ].join('\n'),
  );

  expect(readFileSync(githubEnv, 'utf8')).toBe(
    'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=benchpool/imp\nIMP_ZFS_ALLOW_UIOMOVE_BUG=1\n',
  );
});

test('it creates a legacy dataset for each side of the benchmark', async () => {
  const ctx = setupTest();
  const githubEnv = join(ctx.directoryPath, 'env');

  await $`${process.execPath} ${ctx.scriptPath} create-zfs-pool benchpool /mnt/bench.img 60 bench`
    .env({ PATH: ctx.searchPath, GITHUB_ENV: githubEnv })
    .quiet();

  expect(formatStubCalls(readStubCalls(ctx.directoryPath).slice(-2))).toBe(
    'sudo zfs create -o mountpoint=legacy benchpool/imp/baseline\nsudo zfs create -o mountpoint=legacy benchpool/imp/candidate\n',
  );
});

test('it refuses an argument that its task does not take, and sets nothing up', async () => {
  const ctx = setupTest();

  const result = await $`${process.execPath} ${ctx.scriptPath} turn-on-ksm 1000`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 2,
    stderr:
      'usage: set-up-runner.ts <share-cpu|turn-on-ksm|reserve-huge-pages|name-e2e-registry|install-zfs|create-zfs-pool|install-podman|open-kvm-to-builders|free-disk>\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});

test('it refuses a second argument to install-zfs, and installs nothing', async () => {
  const ctx = setupTest();

  const result = await $`${process.execPath} ${ctx.scriptPath} install-zfs 1073741824 2147483648`
    .env({ PATH: ctx.searchPath })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 2,
    stderr:
      'usage: set-up-runner.ts <share-cpu|turn-on-ksm|reserve-huge-pages|name-e2e-registry|install-zfs|create-zfs-pool|install-podman|open-kvm-to-builders|free-disk> [arc max bytes]\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});
