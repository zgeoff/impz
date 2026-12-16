import { expect, onTestFinished, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubInstanceDocker } from '@impz/scripts/test-utils/create-stub-instance-docker';
import { createStubShellScript } from '@impz/scripts/test-utils/create-stub-shell-script';
import { createStubZfs } from '@impz/scripts/test-utils/create-stub-zfs';
import { createStubZpool } from '@impz/scripts/test-utils/create-stub-zpool';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { waitFor } from '@zgeoff/testing';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-zfs-host-test-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const root = join(directory, 'root');
  const scripts = join(root, 'scripts');
  const deploy = join(root, 'deploy');

  mkdirSync(join(scripts, 'dev'), { recursive: true });
  mkdirSync(deploy);

  copyFileSync(
    new URL('../../../deploy/zfs-pool.json', import.meta.url).pathname,
    join(deploy, 'zfs-pool.json'),
  );

  const stubs = join(directory, 'stubs');

  createStubBin(stubs, 'sudo', { script: '#!/bin/bash\nexec "$@"' });
  createStubZfs(stubs);
  createStubShellScript(stubs, 'dev', undefined, join(scripts, 'dev'));
  createStubShellScript(stubs, 'test-e2e', undefined, scripts);
  createStubShellScript(stubs, 'test-zfs', undefined, scripts);

  return {
    directoryPath: directory,
    stubs,
    scripts,
    moduleVersion: join(directory, 'zfs-version'),
    path: `${stubs}:${process.env['PATH'] ?? ''}`,
    root,
    script: new URL('../../../scripts/zfs-host-test.sh', import.meta.url).pathname,

    // With IMP_ROOT at root, the entry runs the stub scripts there in place of the checkout's own.
    run: [process.execPath, new URL('zfs-host-test.ts', import.meta.url).pathname],
  };
}

test('it runs the unit tests and suites on a bench pool, then releases all it made', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(result.exitCode).toBe(0);

  expect(calls.split('\n')).toStrictEqual([
    'sudo zpool list impbenchPID',
    'zpool list impbenchPID',
    'docker container inspect imp-zfs',
    'docker container inspect imp-zfs-mv-b',
    'docker network inspect imp-zfs-mv',
    `sudo env PATH=${ctx.path} IMP_ZFS_TEST_DIR=${work}/unit ${ctx.directoryPath}/root/scripts/test-zfs.sh`,
    'test-zfs ',
    `sudo zpool create -o ashift=12 -O compression=lz4 -O atime=off -O xattr=sa -O mountpoint=none impbenchPID ${work}/bench.img`,
    `zpool create -o ashift=12 -O compression=lz4 -O atime=off -O xattr=sa -O mountpoint=none impbenchPID ${work}/bench.img`,
    'sudo zfs create -o mountpoint=legacy impbenchPID/imp',
    'zfs create -o mountpoint=legacy impbenchPID/imp',
    'sudo zfs create -o mountpoint=legacy impbenchPID/imp-mv-b',
    'zfs create -o mountpoint=legacy impbenchPID/imp-mv-b',
    'test-e2e --only moves-sets,moves,backups,backups-repo',
    'docker logs imp-zfs',
    'sudo zfs list -r -o name,used,refer,compressratio,recordsize impbenchPID',
    'zfs list -r -o name,used,refer,compressratio,recordsize impbenchPID',
    'docker container inspect imp-zfs-mv-b',
    'docker logs imp-zfs',
    'dev down',
    'docker network rm imp-zfs-mv',
    'sudo zpool list -H -o name',
    'zpool list -H -o name',
    'sudo zpool status -P impbenchPID',
    'zpool status -P impbenchPID',
    'sudo zpool destroy -f impbenchPID',
    'zpool destroy -f impbenchPID',
    'sudo zpool list -H -o name',
    'zpool list -H -o name',
    'sudo zpool status -P',
    'zpool status -P',
    `sudo rm -f ${work}/bench.img`,
    '',
  ]);

  expect(existsSync(join(work, 'bench.img'))).toBeFalse();
  expect(existsSync(join(work, 'summary.txt'))).toBeTrue();

  const owner = readFileSync(join(work, 'data', 'imp-e2e-zfs-owner'), 'utf8').replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(owner).toBe(
    `{"pool":"impbenchPID","root":"impbenchPID/imp","vdev":"${work}/bench.img"}\n`,
  );

  const ownerB = readFileSync(join(work, 'data-mv-b', 'imp-e2e-zfs-owner'), 'utf8').replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(ownerB).toBe(
    `{"pool":"impbenchPID","root":"impbenchPID/imp-mv-b","vdev":"${work}/bench.img"}\n`,
  );
});

test.each([
  [{ IMP_ZFS_SHARD: '1/2' }, 'test-e2e --only moves-sets,backups-repo'],
  [{ IMP_ZFS_SHARD: '2/2' }, 'test-e2e --only moves,backups'],
  [{ IMP_ZFS_E2E_SUITES: 'lifecycle,sleep' }, 'test-e2e --only lifecycle,sleep'],
  [
    { IMP_ZFS_SHARD: '1/2', IMP_ZFS_E2E_SUITES: 'lifecycle,sleep' },
    'test-e2e --only moves-sets,backups-repo,lifecycle,sleep',
  ],
] as const)('it runs the suites that %p picks', (settings, expected) => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
      IMP_ZFS_TEST_UNIT: '0',
      ...settings,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).split('\n');

  expect(result.exitCode).toBe(0);
  expect(calls.filter((call) => call.startsWith('test-e2e'))).toStrictEqual([expected]);
});

test('it refuses an IMP_ZFS_SHARD that names no shard, and runs no suite', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_SHARD: '3/2',
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).split('\n');

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    'IMP_ZFS_SHARD must be <shard>/<count>, such as 1/2, not 3/2',
  );

  expect(calls.filter((call) => call.startsWith('test-e2e'))).toStrictEqual([]);
});

test('it refuses a bench pool name that is taken and touches nothing', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubBin(ctx.stubs, 'zpool');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toMatch(
    /^zfs-host-test: a pool named impbench\d+ already exists; refusing to touch it\n$/u,
  );

  expect(calls).toBe(
    'sudo zpool list impbenchPID\nzpool list impbenchPID\ndocker container inspect imp-zfs\ndocker container inspect imp-zfs-mv-b\ndocker network inspect imp-zfs-mv\n',
  );

  expect(existsSync(join(work, 'bench.img'))).toBeFalse();
});

test('it refuses a work dir that already holds a bench.img and leaves the file as it was', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  writeFileSync(join(work, 'bench.img'), 'another run');
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `zfs-host-test: ${work}/bench.img already exists; refusing to touch it\n`,
  );

  expect(calls).toBe(
    'sudo zpool list impbenchPID\nzpool list impbenchPID\ndocker container inspect imp-zfs\ndocker container inspect imp-zfs-mv-b\ndocker network inspect imp-zfs-mv\n',
  );

  expect(readFileSync(join(work, 'bench.img'), 'utf8')).toBe('another run');
});

test('it refuses a bench.img that is a symlink and leaves the link and its target as they were', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');
  const target = join(ctx.directoryPath, 'another-bench.img');

  mkdirSync(work);
  writeFileSync(target, 'another run');
  symlinkSync(target, join(work, 'bench.img'));
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `zfs-host-test: ${work}/bench.img already exists; refusing to touch it\n`,
  );

  expect(readlinkSync(join(work, 'bench.img'))).toBe(target);
  expect(readFileSync(target, 'utf8')).toBe('another run');
});

test('it never destroys a pool or stops an instance when its own pool create fails', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { create: 'fails' });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(result.exitCode).toBe(1);

  expect(calls.split('\n')).toStrictEqual([
    'sudo zpool list impbenchPID',
    'zpool list impbenchPID',
    'docker container inspect imp-zfs',
    'docker container inspect imp-zfs-mv-b',
    'docker network inspect imp-zfs-mv',
    `sudo zpool create -o ashift=12 -O compression=lz4 -O atime=off -O xattr=sa -O mountpoint=none impbenchPID ${work}/bench.img`,
    `zpool create -o ashift=12 -O compression=lz4 -O atime=off -O xattr=sa -O mountpoint=none impbenchPID ${work}/bench.img`,
    'sudo zpool list -H -o name',
    'zpool list -H -o name',
    'sudo zpool list -H -o name',
    'zpool list -H -o name',
    'sudo zpool status -P',
    'zpool status -P',
    `sudo rm -f ${work}/bench.img`,
    '',
  ]);

  expect(existsSync(join(work, 'bench.img'))).toBeFalse();
});

test('it fails and keeps the pool file, saying so, when the pool will not go', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: 'fails' });
  createStubBin(ctx.stubs, 'dmesg', { script: '#!/bin/bash\necho "[  12.000000] eth0: link up"' });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString().replaceAll(/impbench\d+/gu, 'impbenchPID')).toBe(
    `zfs-host-test: could not destroy impbenchPID; its file stays at ${work}/bench.img\n`,
  );

  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it keeps the pool file, prints the oops and passes when a kernel oops in ZFS holds the pool', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: 'busy' });

  createStubBin(ctx.stubs, 'dmesg', {
    script: `#!/bin/bash\ncat <<'EOF'
[  80.100000] eth0: link up
[  90.200000] usercopy: Kernel memory exposure attempt detected from SLUB object 'zio_buf_comb_16384' (offset 12288, size 20480)!
[  90.200050] ------------[ cut here ]------------
[  90.200100] kernel BUG at mm/usercopy.c:102!
[  90.200200] Oops: invalid opcode: 0000 [#1] SMP NOPTI
[  90.200300] CPU: 0 UID: 900000 PID: 4242 Comm: firecracker Tainted: P O 6.17.0-1-azure
[  90.200400] RIP: 0010:usercopy_abort+0x6c/0x80
[  90.200500]  zfs_uiomove_iter+0x47/0xc0 [zfs]
[  90.200600]  zfs_read+0x3c8/0x500 [zfs]
[  90.200700]  vfs_read+0x24d/0x370
[  90.200800] ---[ end trace 0000000000000000 ]---
[  90.200900] RIP: 0010:usercopy_abort+0x6c/0x80
EOF`,
  });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs));

  expect(result.exitCode).toBe(0);

  expect(result.stderr.toString().replaceAll(/impbench\d+/gu, 'impbenchPID')).toBe(
    `cannot destroy 'impbenchPID': pool is busy
zfs-host-test: a kernel oops in ZFS holds impbenchPID until a reboot; its file stays at ${work}/bench.img
[  90.200000] usercopy: Kernel memory exposure attempt detected from SLUB object 'zio_buf_comb_16384' (offset 12288, size 20480)!
[  90.200100] kernel BUG at mm/usercopy.c:102!
[  90.200200] Oops: invalid opcode: 0000 [#1] SMP NOPTI
[  90.200300] CPU: 0 UID: 900000 PID: 4242 Comm: firecracker Tainted: P O 6.17.0-1-azure
[  90.200500]  zfs_uiomove_iter+0x47/0xc0 [zfs]
[  90.200600]  zfs_read+0x3c8/0x500 [zfs]
`,
  );

  expect(calls).toMatch(/^dmesg --since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/mu);
  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it fails and keeps the pool file when an oops outside ZFS sits beside a ZFS warning', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: 'busy' });

  createStubBin(ctx.stubs, 'dmesg', {
    script: `#!/bin/bash\ncat <<'EOF'
[  90.200050] ------------[ cut here ]------------
[  90.200100] kernel BUG at mm/slub.c:500!
[  90.200200] Oops: invalid opcode: 0000 [#1] SMP NOPTI
[  90.200500]  kmem_cache_free+0x10/0x40
[  90.200600] ---[ end trace 0000000000000000 ]---
[  95.300000] ------------[ cut here ]------------
[  95.300100] WARNING: CPU: 1 PID: 77 at module/zfs/txg.c:600 txg_wait_synced+0x20/0x40 [zfs]
[  95.300200]  txg_wait_synced+0x20/0x40 [zfs]
[  95.300300] ---[ end trace 0000000000000000 ]---
EOF`,
  });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString().replaceAll(/impbench\d+/gu, 'impbenchPID')).toBe(
    `cannot destroy 'impbenchPID': pool is busy
zfs-host-test: could not destroy impbenchPID; its file stays at ${work}/bench.img
`,
  );

  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it fails and keeps the pool file when a ZFS soft lockup comes before an oops outside ZFS', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: 'busy' });

  createStubBin(ctx.stubs, 'dmesg', {
    script: `#!/bin/bash\ncat <<'EOF'
[  80.100000] watchdog: BUG: soft lockup - CPU#2 stuck for 26s! [z_wr_iss:812]
[  80.100100] CPU: 2 UID: 0 PID: 812 Comm: z_wr_iss Tainted: P O 6.17.0-1-azure
[  80.100200]  zio_execute+0x90/0x130 [zfs]
[  80.100300]  taskq_thread+0x2a0/0x4d0 [spl]
[  90.200050] ------------[ cut here ]------------
[  90.200100] kernel BUG at mm/slub.c:500!
[  90.200200] Oops: invalid opcode: 0000 [#1] SMP NOPTI
[  90.200500]  kmem_cache_free+0x10/0x40
[  90.200600] ---[ end trace 0000000000000000 ]---
EOF`,
  });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString().replaceAll(/impbench\d+/gu, 'impbenchPID')).toBe(
    `cannot destroy 'impbenchPID': pool is busy
zfs-host-test: could not destroy impbenchPID; its file stays at ${work}/bench.img
`,
  );

  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it keeps the pool file and passes when a page-fault oops in ZFS holds the pool', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: 'busy' });

  createStubBin(ctx.stubs, 'dmesg', {
    script: `#!/bin/bash\ncat <<'EOF'
[  90.200000] BUG: unable to handle page fault for address: ffffa0b1c0000000
[  90.200100] #PF: supervisor read access in kernel mode
[  90.200200] Oops: 0000 [#1] SMP NOPTI
[  90.200300] CPU: 1 UID: 900000 PID: 4343 Comm: firecracker Tainted: P O 6.17.0-1-azure
[  90.200400]  zfs_read+0x3c8/0x500 [zfs]
[  90.200500] ---[ end trace 0000000000000000 ]---
EOF`,
  });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(0);

  expect(result.stderr.toString().replaceAll(/impbench\d+/gu, 'impbenchPID')).toBe(
    `cannot destroy 'impbenchPID': pool is busy
zfs-host-test: a kernel oops in ZFS holds impbenchPID until a reboot; its file stays at ${work}/bench.img
[  90.200200] Oops: 0000 [#1] SMP NOPTI
[  90.200300] CPU: 1 UID: 900000 PID: 4343 Comm: firecracker Tainted: P O 6.17.0-1-azure
[  90.200400]  zfs_read+0x3c8/0x500 [zfs]
`,
  );

  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it fails and keeps the pool file when a destroy fails for a reason other than a busy pool after a ZFS oops', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: 'fails' });

  createStubBin(ctx.stubs, 'dmesg', {
    script: `#!/bin/bash\ncat <<'EOF'
[  90.200100] kernel BUG at mm/usercopy.c:102!
[  90.200200] Oops: invalid opcode: 0000 [#1] SMP NOPTI
[  90.200500]  zfs_uiomove_iter+0x47/0xc0 [zfs]
[  90.200600] ---[ end trace 0000000000000000 ]---
EOF`,
  });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString().replaceAll(/impbench\d+/gu, 'impbenchPID')).toBe(
    `zfs-host-test: could not destroy impbenchPID; its file stays at ${work}/bench.img\n`,
  );

  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it refuses a work dir that already holds a data dir and leaves it as it was', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(join(work, 'data'), { recursive: true });
  writeFileSync(join(work, 'data', 'imp.db'), 'another run');
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `zfs-host-test: ${work}/data already exists; refusing to touch it\n`,
  );

  expect(calls).toBe(
    'sudo zpool list impbenchPID\nzpool list impbenchPID\ndocker container inspect imp-zfs\ndocker container inspect imp-zfs-mv-b\ndocker network inspect imp-zfs-mv\n',
  );

  expect(readFileSync(join(work, 'data', 'imp.db'), 'utf8')).toBe('another run');
});

test('it refuses an imp-zfs container that is already there and touches nothing', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  createStubInstanceDocker(ctx.stubs, { containers: ['imp-zfs'] });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'zfs-host-test: a container named imp-zfs already exists; refusing to touch it\n',
  );

  expect(calls).toBe(
    'sudo zpool list impbenchPID\nzpool list impbenchPID\ndocker container inspect imp-zfs\ndocker container inspect imp-zfs-mv-b\ndocker network inspect imp-zfs-mv\n',
  );

  expect(existsSync(join(work, 'data'))).toBeFalse();
});

test('it refuses a work dir that already holds the moves suites’ B data dir and leaves it as it was', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(join(work, 'data-mv-b'), { recursive: true });
  writeFileSync(join(work, 'data-mv-b', 'imp.db'), 'another run');
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `zfs-host-test: ${work}/data-mv-b already exists; refusing to touch it\n`,
  );

  expect(calls).toBe(
    'sudo zpool list impbenchPID\nzpool list impbenchPID\ndocker container inspect imp-zfs\ndocker container inspect imp-zfs-mv-b\ndocker network inspect imp-zfs-mv\n',
  );

  expect(readFileSync(join(work, 'data-mv-b', 'imp.db'), 'utf8')).toBe('another run');
  expect(existsSync(join(work, 'data'))).toBeFalse();
});

test('it refuses an imp-zfs-mv-b container that is already there and touches nothing', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  createStubInstanceDocker(ctx.stubs, { containers: ['imp-zfs-mv-b'] });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'zfs-host-test: a container named imp-zfs-mv-b already exists; refusing to touch it\n',
  );

  expect(calls).toBe(
    'sudo zpool list impbenchPID\nzpool list impbenchPID\ndocker container inspect imp-zfs\ndocker container inspect imp-zfs-mv-b\ndocker network inspect imp-zfs-mv\n',
  );

  expect(existsSync(join(work, 'data'))).toBeFalse();
});

test('it refuses an imp-zfs-mv network that is already there and touches nothing', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  createStubInstanceDocker(ctx.stubs, { containers: [], networks: ['imp-zfs-mv'] });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'zfs-host-test: a network named imp-zfs-mv already exists; refusing to touch it\n',
  );

  expect(calls).toBe(
    'sudo zpool list impbenchPID\nzpool list impbenchPID\ndocker container inspect imp-zfs\ndocker container inspect imp-zfs-mv-b\ndocker network inspect imp-zfs-mv\n',
  );

  expect(existsSync(join(work, 'data'))).toBeFalse();
});

test('it makes a work dir that does not exist yet, parents included', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'not', 'yet', 'work');

  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(0);
  expect(existsSync(join(work, 'summary.txt'))).toBeTrue();
});

test('it stops the suites, the moves suites’ B, the instance and the pool when it gets SIGTERM during the run', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');
  const started = join(ctx.directoryPath, 'suites-started');

  // The moves suites start B once the run is under way.
  createStubInstanceDocker(ctx.stubs, {
    containers: [],
    startedLater: { marker: started, containers: ['imp-zfs-mv-b'] },
  });

  mkdirSync(work);
  createStubZpool(ctx.stubs);

  createStubShellScript(
    ctx.stubs,
    'test-e2e',
    { script: `#!/bin/bash\n: >'${started}'; exec sleep 30` },
    ctx.scripts,
  );

  createStubShellScript(
    ctx.stubs,
    'dev',
    { recordEnv: ['IMP_DEV_NAME', 'IMP_DEV_DATA'] },
    join(ctx.directoryPath, 'root', 'scripts', 'dev'),
  );

  const subprocess = Bun.spawn(ctx.run, {
    stdout: 'ignore',
    stderr: 'ignore',
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  onTestFinished(() => {
    subprocess.kill('SIGKILL');
  });

  await waitFor(() => readFileSync(started), { timeoutMs: 10_000 });

  subprocess.kill('SIGTERM');

  const exitCode = await subprocess.exited;

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(exitCode).toBe(143);

  expect(calls.split('\n').slice(-21)).toStrictEqual([
    'test-e2e --only moves-sets,moves,backups,backups-repo',
    'docker container inspect imp-zfs-mv-b',
    'docker logs imp-zfs-mv-b',
    'dev down',
    `  IMP_DEV_NAME=imp-zfs-mv-b IMP_DEV_DATA=${work}/data-mv-b`,
    'docker logs imp-zfs',
    'dev down',
    `  IMP_DEV_NAME=imp-zfs IMP_DEV_DATA=${work}/data`,
    'docker network rm imp-zfs-mv',
    'sudo zpool list -H -o name',
    'zpool list -H -o name',
    'sudo zpool status -P impbenchPID',
    'zpool status -P impbenchPID',
    'sudo zpool destroy -f impbenchPID',
    'zpool destroy -f impbenchPID',
    'sudo zpool list -H -o name',
    'zpool list -H -o name',
    'sudo zpool status -P',
    'zpool status -P',
    `sudo rm -f ${work}/bench.img`,
    '',
  ]);

  expect(existsSync(join(work, 'bench.img'))).toBeFalse();
});

test('it destroys the pool and removes its file when SIGTERM comes during the pool create', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');
  const startedMarker = join(ctx.directoryPath, 'create-started');
  const release = join(ctx.directoryPath, 'create-release');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { create: { startedMarker, release } });

  const subprocess = Bun.spawn(ctx.run, {
    stdout: 'ignore',
    stderr: 'ignore',
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  onTestFinished(() => {
    subprocess.kill('SIGKILL');
  });

  await waitFor(() => readFileSync(startedMarker), { timeoutMs: 10_000 });

  // The create holds until the release, so the signal lands inside it.
  subprocess.kill('SIGTERM');

  writeFileSync(release, '');

  const exitCode = await subprocess.exited;

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(
    /impbench\d+/gu,
    'impbenchPID',
  );

  expect(exitCode).toBe(143);

  expect(calls.split('\n').slice(-12)).toStrictEqual([
    'sudo zpool list -H -o name',
    'zpool list -H -o name',
    'sudo zpool status -P impbenchPID',
    'zpool status -P impbenchPID',
    'sudo zpool destroy -f impbenchPID',
    'zpool destroy -f impbenchPID',
    'sudo zpool list -H -o name',
    'zpool list -H -o name',
    'sudo zpool status -P',
    'zpool status -P',
    `sudo rm -f ${work}/bench.img`,
    '',
  ]);

  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe('');
  expect(existsSync(join(work, 'bench.img'))).toBeFalse();
});

test('it finishes cleanup and exits as stopped when SIGTERM comes during cleanup after the suites pass', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');
  const startedMarker = join(ctx.directoryPath, 'destroy-started');
  const release = join(ctx.directoryPath, 'destroy-release');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: { startedMarker, release } });

  const subprocess = Bun.spawn(ctx.run, {
    stdout: 'ignore',
    stderr: 'ignore',
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  onTestFinished(() => {
    subprocess.kill('SIGKILL');
  });

  await waitFor(() => readFileSync(startedMarker), { timeoutMs: 10_000 });

  // The destroy holds until the release, so the signal lands inside cleanup.
  subprocess.kill('SIGTERM');

  writeFileSync(release, '');

  const exitCode = await subprocess.exited;

  expect(exitCode).toBe(143);
  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe('');
  expect(existsSync(join(work, 'bench.img'))).toBeFalse();
  expect(existsSync(join(work, 'summary.txt'))).toBeTrue();
});

test('it fails, saying so, when the pool file will not go', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);

  createStubBin(ctx.stubs, 'rm', {
    script: `#!/bin/bash\necho "rm: cannot remove '$2': Operation not permitted" >&2; exit 1`,
  });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `rm: cannot remove '${work}/bench.img': Operation not permitted\nzfs-host-test: could not remove ${work}/bench.img\n`,
  );

  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it keeps the pool file and fails while a pool still uses it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: 'ignored' });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `zfs-host-test: a pool still uses ${work}/bench.img; it stays\n`,
  );

  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it removes its pool file while another pool uses a vdev path that only starts with it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  writeFileSync(join(ctx.stubs, 'pools'), `tank ${work}/bench.img old\n`);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).not.toContain('it stays');
  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe(`tank ${work}/bench.img old\n`);
  expect(existsSync(join(work, 'bench.img'))).toBeFalse();
});

test('it keeps the pool file and fails while another pool uses a vdev path equal to it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  writeFileSync(join(ctx.stubs, 'pools'), `tank ${work}/bench.img\n`);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `zfs-host-test: a pool still uses ${work}/bench.img; it stays\n`,
  );

  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe(`tank ${work}/bench.img\n`);
  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it destroys its pool and removes the file when the work dir path holds spaces', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work dir');

  mkdirSync(work);
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe('');
  expect(existsSync(join(work, 'bench.img'))).toBeFalse();
});

test('it destroys its pool and removes the file when the work dir path holds a state word', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work  ONLINE dir');

  mkdirSync(work);
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe('');
  expect(existsSync(join(work, 'bench.img'))).toBeFalse();
});

test('it keeps the pool file and fails when zpool cannot say what uses it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');
  createStubInstanceDocker(ctx.stubs, { containers: [] });

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { queries: 'fail' });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.path,
      IMP_ROOT: ctx.root,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_TEST_UNIT: '0',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `zfs-host-test: zpool cannot say which pools use ${work}/bench.img; it stays\n`,
  );

  expect(existsSync(join(work, 'bench.img'))).toBeTrue();
});

test('it refuses to run when the zfs module is not loaded and touches nothing', () => {
  const ctx = setupTest();
  const work = join(ctx.directoryPath, 'work');

  createStubInstanceDocker(ctx.stubs, { containers: [] });
  createStubZpool(ctx.stubs);

  const result = Bun.spawnSync([ctx.script], {
    env: {
      PATH: ctx.path,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_BENCH_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: join(ctx.directoryPath, 'no-zfs-module', 'version'),
    },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'zfs-host-test: load the zfs module first (sudo modprobe zfs)\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.stubs))).toBe('');
  expect(existsSync(work)).toBeFalse();
});
