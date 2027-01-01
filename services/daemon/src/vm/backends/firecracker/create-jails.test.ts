import { expect, onTestFinished, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { buildStubMounts } from '../../../test-utils/vm/build-stub-mounts';
import { buildStubUidProcesses } from '../../../test-utils/vm/build-stub-uid-processes';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { writeStubUffdStats } from '../../../test-utils/vm/write-stub-uffd-stats';
import {
  buildJailerCommand,
  createJails,
  listBoundDirs,
  listMountsUnder,
  setupTemplateFile,
} from './create-jails';
import { setupLaunchCommand } from './setup-launch-command';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-jail-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const mounts = buildStubMounts();
  const processes = buildStubUidProcesses();
  const logs = captureImpdLogs();
  const steps: string[] = [];

  const jails = createJails({
    jailerBin: 'jailer',
    firecrackerBin: '/usr/local/bin/firecracker',
    chrootBase: join(dataDir, 'jail'),
    run: (argv) => {
      steps.push(argv.join(' '));

      return mounts.run(argv);
    },
    readMounts: mounts.readMounts,
    ...processes.deps,
    killCgroup: (impId) => {
      steps.push(`kill cgroup ${impId}`);
      processes.deps.killCgroup(impId);
    },
    killUidPid: (pid, uid) => {
      steps.push(`kill ${String(pid)}`);
      processes.deps.killUidPid(pid, uid);
    },
    wait: () => Promise.resolve(),
  });

  const createImpDir = (impId: string) => {
    const paths = buildTestVmPaths(dataDir, impId);

    mkdirSync(paths.directory, { recursive: true });

    return { paths, root: join(dataDir, 'jail', 'firecracker', impId, 'root') };
  };

  return {
    dataDir,
    mounts,
    processes,
    logs,
    steps,
    jails,
    createImpDir,

    // the test's own uid, because a chown to another uid needs root
    user: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
  };
}

test('#buildJailerCommand execs Firecracker in place with the API socket at its own path', () => {
  const command = buildJailerCommand({
    jailerBin: 'jailer',
    firecrackerBin: '/usr/local/bin/firecracker',
    chrootBase: '/data/jail',
    impId: 'i1',
    user: { uid: 900_001, gid: 900_001 },
    apiSocket: '/data/imps/i1/run/api.sock',
  });

  expect(command).toStrictEqual([
    'jailer',
    '--id',
    'i1',
    '--exec-file',
    '/usr/local/bin/firecracker',
    '--uid',
    '900001',
    '--gid',
    '900001',
    '--chroot-base-dir',
    '/data/jail',
    '--',
    '--api-sock',
    '/data/imps/i1/run/api.sock',
  ]);
});

test('#buildJailerCommand joins the namespace of the guest before it execs Firecracker', () => {
  const command = buildJailerCommand({
    jailerBin: 'jailer',
    firecrackerBin: '/usr/local/bin/firecracker',
    chrootBase: '/data/jail',
    impId: 'i1',
    user: { uid: 900_001, gid: 900_001 },
    apiSocket: '/data/imps/i1/run/api.sock',
    netnsPath: '/var/run/netns/imp-dev-7',
  });

  expect(command.slice(command.indexOf('--chroot-base-dir'))).toStrictEqual([
    '--chroot-base-dir',
    '/data/jail',
    '--netns',
    '/var/run/netns/imp-dev-7',
    '--',
    '--api-sock',
    '/data/imps/i1/run/api.sock',
  ]);
});

test('#listBoundDirs binds only the imp dir when the snapshot dir lives inside it', () => {
  expect(listBoundDirs(buildTestVmPaths('/data', 'i1'))).toStrictEqual(['/data/imps/i1']);
});

test('#listBoundDirs binds the snapshot dir too when it lives outside the imp dir', () => {
  const paths = { ...buildTestVmPaths('/data', 'i1'), snapshotDir: '/data/mem/i1' };

  expect(listBoundDirs(paths)).toStrictEqual(['/data/imps/i1', '/data/mem/i1']);
});

test('#listMountsUnder lists the mounts at or under a root, shallowest first, with escapes decoded', () => {
  const mounts = [
    '/dev/sda1 / ext4 rw 0 0',
    'src /j/root/data/imps/i1 ext4 rw 0 0',
    'src /j/root ext4 rw 0 0',
    String.raw`src /j/root/my\040dir ext4 rw 0 0`,
    'src /j/rootless ext4 rw 0 0',
  ].join('\n');

  expect(listMountsUnder(mounts, '/j/root')).toStrictEqual([
    '/j/root',
    '/j/root/my dir',
    '/j/root/data/imps/i1',
  ]);
});

test('#prepare binds the imp in at its own path, read-only files after, then makes the root rprivate', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const kernel = join(ctx.dataDir, 'vmlinux');

  writeFileSync(kernel, '');
  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({
    impId: 'i1',
    user: ctx.user,
    paths: imp.paths,
    readOnlyFiles: [kernel],
  });

  expect(ctx.mounts.calls).toStrictEqual([
    `mount --bind ${imp.root} ${imp.root}`,
    `mount --make-private ${imp.root}`,
    `mount --rbind -o nosuid=recursive,nodev=recursive ${imp.paths.directory} ${imp.root}${imp.paths.directory}`,
    `mount --bind ${kernel} ${imp.root}${kernel}`,
    `mount -o remount,bind,ro,nosuid,nodev ${imp.root}${kernel}`,
    `mount --make-rprivate ${imp.root}`,
  ]);
});

test('#prepare returns the jailer command for the imp', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  const command = await ctx.jails.prepare({
    impId: 'i1',
    user: ctx.user,
    paths: imp.paths,
    readOnlyFiles: [],
  });

  expect(command).toStrictEqual([
    'jailer',
    '--id',
    'i1',
    '--exec-file',
    '/usr/local/bin/firecracker',
    '--uid',
    String(ctx.user.uid),
    '--gid',
    String(ctx.user.gid),
    '--chroot-base-dir',
    join(ctx.dataDir, 'jail'),
    '--',
    '--api-sock',
    imp.paths.apiSocket,
  ]);
});

test('#prepare makes the run and snapshot dirs of the imp', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  expect(lstatSync(imp.paths.runDir).isDirectory()).toBeTrue();
  expect(lstatSync(imp.paths.snapshotDir).isDirectory()).toBeTrue();
});

test('#prepare unmounts the binds of the last jail deepest first before it binds again', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);

  ctx.mounts.calls.length = 0;

  await ctx.jails.prepare(plan);

  expect(ctx.mounts.calls).toStrictEqual([
    `umount ${imp.root}${imp.paths.directory}`,
    `umount ${imp.root}`,
    `mount --bind ${imp.root} ${imp.root}`,
    `mount --make-private ${imp.root}`,
    `mount --rbind -o nosuid=recursive,nodev=recursive ${imp.paths.directory} ${imp.root}${imp.paths.directory}`,
    `mount --make-rprivate ${imp.root}`,
  ]);
});

test('#prepare removes what the last jailer made in the chroot', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);

  mkdirSync(join(imp.root, 'dev', 'net'), { recursive: true });
  mkdirSync(join(imp.root, 'firecracker'));
  writeFileSync(join(imp.root, 'firecracker.pid'), '1');

  await ctx.jails.prepare(plan);

  // dev/ itself can return, as a parent of the imp dir's bind when the data dir sits on /dev/shm
  expect(existsSync(join(imp.root, 'dev', 'net'))).toBeFalse();
  expect(existsSync(join(imp.root, 'firecracker'))).toBeFalse();
  expect(existsSync(join(imp.root, 'firecracker.pid'))).toBeFalse();
});

test('#prepare rebuilds the chroot so a symlink the last VM planted leads nowhere', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };
  const elsewhere = join(ctx.dataDir, 'elsewhere');
  const top = join(imp.root, imp.paths.directory.split('/')[1] ?? '');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);
  await ctx.jails.release('i1');

  mkdirSync(elsewhere);
  rmSync(top, { recursive: true });
  symlinkSync(elsewhere, top);

  await ctx.jails.prepare(plan);

  expect(lstatSync(join(imp.root, imp.paths.directory)).isDirectory()).toBeTrue();
  expect(readdirSync(elsewhere)).toStrictEqual([]);
});

test('#prepare refuses a planted symlink as a snapshot file before any mount', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const outside = join(ctx.dataDir, 'outside');

  writeFileSync(imp.paths.disk, '');
  writeFileSync(outside, '');
  mkdirSync(imp.paths.snapshotDir, { recursive: true });
  writeFileSync(imp.paths.memFile, '');
  symlinkSync(outside, imp.paths.vmstate);

  await expect(
    ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] }),
  ).rejects.toThrowWithMessage(Error, `${imp.paths.vmstate} is not a regular file`);

  expect(ctx.mounts.mounted).toStrictEqual([]);
});

test('#prepare replaces a symlink in place of run/ with a directory', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');
  symlinkSync(ctx.dataDir, imp.paths.runDir);

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  expect(lstatSync(imp.paths.runDir).isDirectory()).toBeTrue();
});

test('#prepare keeps the snapshot dir readable by all and writable by impd only', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  expect(lstatSync(imp.paths.snapshotDir).mode & 0o777).toBe(0o755);
});

test('#prepare empties run/ and keeps the snapshot readable by the jail group before a wake', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');
  mkdirSync(imp.paths.snapshotDir, { recursive: true });
  writeFileSync(imp.paths.vmstate, 'vmstate');
  writeFileSync(imp.paths.memFile, 'mem');
  mkdirSync(join(imp.paths.runDir, 'planted'), { recursive: true });
  writeFileSync(join(imp.paths.runDir, 'planted', 'payload'), 'x');
  writeFileSync(join(imp.paths.runDir, 'api.sock'), 'not a socket');

  Bun.spawnSync(['mkfifo', join(imp.paths.runDir, 'fifo')]);

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  expect(readdirSync(imp.paths.runDir)).toStrictEqual([]);
  expect(lstatSync(imp.paths.vmstate).mode & 0o777).toBe(0o640);
  expect(lstatSync(imp.paths.memFile).mode & 0o777).toBe(0o640);
});

test('#prepare refuses a new jail while a mount stays after its umount', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);

  ctx.mounts.keepAfterUmount(imp.root);

  await expect(ctx.jails.prepare(plan)).rejects.toThrowWithMessage(
    Error,
    `jail i1: ${imp.root} still has mounts`,
  );
});

test('#prepare fails with the stderr of a mount that fails', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  ctx.mounts.failMount(imp.root, `mount: ${imp.root}: permission denied.\n`);

  await expect(
    ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] }),
  ).rejects.toThrowWithMessage(
    Error,
    `mount --bind ${imp.root} ${imp.root}: mount: ${imp.root}: permission denied.`,
  );
});

test('#prepare kills the jail cgroup and each process of the jail uid before it touches a mount', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  ctx.processes.start(900_001, 4242);
  ctx.mounts.addMount(imp.root);
  ctx.mounts.refuseUmount(imp.root);

  await expect(
    ctx.jails.prepare({
      impId: 'i1',
      user: { uid: 900_001, gid: 900_001 },
      paths: imp.paths,
      readOnlyFiles: [],
    }),
  ).rejects.toThrowWithMessage(
    Error,
    `umount --lazy ${imp.root}: umount: ${imp.root}: target is busy.`,
  );

  expect(ctx.steps).toStrictEqual([
    'kill cgroup i1',
    'kill 4242',
    `umount ${imp.root}`,
    `umount --lazy ${imp.root}`,
  ]);
});

test('#prepare refuses a start while a process of the jail uid survives the kills', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  ctx.processes.start(900_001, 4242);
  ctx.processes.surviveKills(4242);

  await expect(
    ctx.jails.prepare({
      impId: 'i1',
      user: { uid: 900_001, gid: 900_001 },
      paths: imp.paths,
      readOnlyFiles: [],
    }),
  ).rejects.toThrowWithMessage(VmSurvivedError, 'jail i1: uid 900001 still runs processes');

  expect(ctx.mounts.mounted).toStrictEqual([]);
});

test('#remove waits for a killed VM of the jail uid that takes long to exit, then removes the jail', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  ctx.processes.ownRoot(imp.root, 900_001);
  ctx.processes.start(900_001, 4242);
  ctx.processes.exitSlowly(4242, 200);

  await ctx.jails.remove('i1');

  expect(ctx.mounts.mounted).toStrictEqual([]);
  expect(existsSync(join(ctx.dataDir, 'jail', 'firecracker', 'i1'))).toBeFalse();
});

test('#remove refuses a jail whose killed VM never finishes its exit, and keeps its mounts', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  ctx.processes.ownRoot(imp.root, 900_001);
  ctx.processes.start(900_001, 4242);
  ctx.processes.exitSlowly(4242, Infinity);

  await expect(ctx.jails.remove('i1')).rejects.toThrowWithMessage(
    VmSurvivedError,
    'jail i1: uid 900001 still runs processes',
  );

  expect(ctx.mounts.mounted).toIncludeAllMembers([imp.root]);
});

test('#prepare refuses a scratch file inside a bound dir, where it would land in the real one', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const scratch = join(imp.paths.directory, 'placeholder.ext4');

  writeFileSync(imp.paths.disk, '');

  await expect(
    ctx.jails.prepare({
      impId: 'i1',
      user: ctx.user,
      paths: imp.paths,
      readOnlyFiles: [],
      scratchFiles: [{ path: scratch, sizeFrom: scratch }],
    }),
  ).rejects.toThrowWithMessage(Error, `jail i1: ${scratch} is inside a bound directory`);

  expect(existsSync(scratch)).toBeFalse();
});

test('#prepare makes a restore jail before its disk exists', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  await expect(
    ctx.jails.prepare({
      impId: 'i1',
      user: ctx.user,
      paths: imp.paths,
      readOnlyFiles: [],
      isDiskLate: true,
    }),
  ).toResolve();
});

test('#setupDiskOwner refuses a disk the clone left as a symlink', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const outside = join(ctx.dataDir, 'outside');

  await ctx.jails.prepare({
    impId: 'i1',
    user: ctx.user,
    paths: imp.paths,
    readOnlyFiles: [],
    isDiskLate: true,
  });

  writeFileSync(outside, '');
  symlinkSync(outside, imp.paths.disk);

  expect(() => {
    ctx.jails.setupDiskOwner(imp.paths, ctx.user);
  }).toThrowWithMessage(Error, `${imp.paths.disk} is not a regular file`);
});

test('#setupDiskOwner hands a regular disk to the jail user', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  await ctx.jails.prepare({
    impId: 'i1',
    user: ctx.user,
    paths: imp.paths,
    readOnlyFiles: [],
    isDiskLate: true,
  });

  writeFileSync(imp.paths.disk, '');

  ctx.jails.setupDiskOwner(imp.paths, ctx.user);

  expect(lstatSync(imp.paths.disk).uid).toBe(ctx.user.uid);
});

test('#prepareBuild binds the work dir and the read-only files of a template build', async () => {
  const ctx = setupTest();
  const work = join(ctx.dataDir, 'templates', '.build-1');
  const runDir = join(work, 'run');
  const kernel = join(ctx.dataDir, 'vmlinux');
  const buildRoot = join(ctx.dataDir, 'jail', 'firecracker', 'tpl-build', 'root');

  mkdirSync(runDir, { recursive: true });
  writeFileSync(kernel, '');

  await ctx.jails.prepareBuild({
    id: 'tpl-build',
    user: ctx.user,
    workDir: work,
    paths: {
      runDir,
      apiSocket: join(runDir, 'api.sock'),
      vsockSocket: join(runDir, 'vsock.sock'),
      logFile: join(runDir, 'firecracker.log'),
      pidFile: join(runDir, 'pid'),
    },
    readOnlyFiles: [kernel],
    scratchFiles: [],
  });

  expect(ctx.mounts.calls).toStrictEqual([
    `mount --bind ${buildRoot} ${buildRoot}`,
    `mount --make-private ${buildRoot}`,
    `mount --rbind -o nosuid=recursive,nodev=recursive ${work} ${buildRoot}${work}`,
    `mount --bind ${kernel} ${buildRoot}${kernel}`,
    `mount -o remount,bind,ro,nosuid,nodev ${buildRoot}${kernel}`,
    `mount --make-rprivate ${buildRoot}`,
  ]);
});

test('#prepare sizes a scratch file from the file named for its size, which need not be the scratch path', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const named = join(ctx.dataDir, 'imps', 'gone', 'disk.ext4');
  const root = join(ctx.dataDir, 'jail', 'firecracker', 'i1', 'root');

  writeFileSync(imp.paths.disk, '');
  truncateSync(imp.paths.disk, 2 * 1024 * 1024);

  await ctx.jails.prepare({
    impId: 'i1',
    user: ctx.user,
    paths: imp.paths,
    readOnlyFiles: [],
    scratchFiles: [{ path: named, sizeFrom: imp.paths.disk }],
  });

  expect(lstatSync(join(root, named)).size).toBe(2 * 1024 * 1024);
  expect(existsSync(named)).toBeFalse();
});

test('#prepareBuild gives the build a placeholder of its own in the chroot and leaves the shared one untouched', async () => {
  const ctx = setupTest();
  const work = join(ctx.dataDir, 'templates', '.build-1');
  const runDir = join(work, 'run');
  const placeholder = join(ctx.dataDir, 'templates', 'placeholder.ext4');
  const buildRoot = join(ctx.dataDir, 'jail', 'firecracker', 'tpl-build', 'root');

  mkdirSync(runDir, { recursive: true });
  writeFileSync(placeholder, 'shared');
  truncateSync(placeholder, 1024 * 1024);

  await ctx.jails.prepareBuild({
    id: 'tpl-build',
    user: ctx.user,
    workDir: work,
    paths: {
      runDir,
      apiSocket: join(runDir, 'api.sock'),
      vsockSocket: join(runDir, 'vsock.sock'),
      logFile: join(runDir, 'firecracker.log'),
      pidFile: join(runDir, 'pid'),
    },
    readOnlyFiles: [],
    scratchFiles: [{ path: placeholder, sizeFrom: placeholder }],
  });

  expect(lstatSync(join(buildRoot, placeholder)).size).toBe(1024 * 1024);
  expect(readFileSync(join(buildRoot, placeholder), 'utf8')).not.toStartWith('shared');
  expect(readFileSync(placeholder, 'utf8')).toStartWith('shared');
  expect(ctx.mounts.calls).toSatisfyAll((call: string) => !call.includes('placeholder'));
});

test('#release detaches a busy mount lazily', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  ctx.mounts.refusePlainUmount(imp.root);

  ctx.mounts.calls.length = 0;

  await ctx.jails.release('i1');

  expect(ctx.mounts.calls).toStrictEqual([
    `umount ${imp.root}${imp.paths.directory}`,
    `umount ${imp.root}`,
    `umount --lazy ${imp.root}`,
  ]);

  expect(ctx.mounts.mounted).toStrictEqual([]);
});

test('#release fails with the stderr of a lazy umount that fails too', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  ctx.mounts.refuseUmount(imp.root);

  await expect(ctx.jails.release('i1')).rejects.toThrowWithMessage(
    Error,
    `umount --lazy ${imp.root}: umount: ${imp.root}: target is busy.`,
  );
});

test('#remove unmounts a jail and deletes its dir', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });
  await ctx.jails.remove('i1');

  expect(ctx.mounts.mounted).toStrictEqual([]);
  expect(existsSync(join(ctx.dataDir, 'jail', 'firecracker', 'i1'))).toBeFalse();
});

test('#remove rejects a jail that still has mounts after its unmount', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  ctx.mounts.keepAfterUmount(imp.root);

  await expect(ctx.jails.remove('i1')).rejects.toThrow(/still has \d+ mounts/u);
});

test('#remove keeps the dir of a jail that still has mounts after its unmount', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  ctx.mounts.keepAfterUmount(imp.root);

  await ctx.jails.remove('i1').catch(() => {});

  expect(existsSync(imp.root)).toBeTrue();
});

test('#removeOrphans removes the jails of ids it is not given and returns those ids', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);
  await ctx.jails.prepare({ ...plan, impId: 'i2' });

  const removed = await ctx.jails.removeOrphans(new Set(['i2']));

  expect(removed).toStrictEqual(['i1']);
  expect(existsSync(join(ctx.dataDir, 'jail', 'firecracker', 'i1'))).toBeFalse();
  expect(existsSync(join(ctx.dataDir, 'jail', 'firecracker', 'i2'))).toBeTrue();
});

test('#removeOrphans never touches the files of the imp an orphan jail bound', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, 'disk');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });
  await ctx.jails.removeOrphans(new Set());

  expect(readFileSync(imp.paths.disk, 'utf8')).toBe('disk');
});

test('#removeOrphans logs and keeps an orphan jail that will not unmount, and removes the rest', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };
  const deepest = `${imp.root}${imp.paths.directory}`;

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);
  await ctx.jails.prepare({ ...plan, impId: 'i2' });

  ctx.mounts.refuseUmount(deepest);

  const removed = await ctx.jails.removeOrphans(new Set());

  expect(removed).toStrictEqual(['i2']);

  expect(ctx.logs).toStrictEqual([
    `WARNING impd.jail jail i1: umount --lazy ${deepest}: umount: ${deepest}: target is busy.`,
  ]);

  expect(existsSync(imp.root)).toBeTrue();
});

test('#seal hands run/ back to impd with its log and a new pid file', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  chmodSync(imp.paths.runDir, 0o700);
  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.pidFile, '1\n');

  ctx.jails.seal(imp.paths, 4242);

  expect(lstatSync(imp.paths.runDir).mode & 0o777).toBe(0o755);
  expect(readdirSync(imp.paths.runDir).toSorted()).toStrictEqual(['firecracker.log', 'pid']);
  expect(readFileSync(imp.paths.pidFile, 'utf8')).toBe('4242\n');
});

test('#removeUffdDevice removes the userfaultfd node the jailer made and leaves the other devices', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  mkdirSync(join(imp.root, 'dev'), { recursive: true });
  writeFileSync(join(imp.root, 'dev', 'userfaultfd'), '');
  writeFileSync(join(imp.root, 'dev', 'kvm'), '');

  ctx.jails.removeUffdDevice('i1');

  expect(existsSync(join(imp.root, 'dev', 'userfaultfd'))).toBeFalse();
  expect(existsSync(join(imp.root, 'dev', 'kvm'))).toBeTrue();
});

test("#seal keeps a page handler's socket, pid file and stats file in run/", async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  const handler = Bun.listen({ unix: imp.paths.uffdSocket, socket: { data: () => {} } });

  onTestFinished(() => {
    handler.stop(true);
  });

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.uffdPidFile, '4243\n');
  writeStubUffdStats(imp.paths.uffdStatsFile, { faults: 0, blocks: 0, serveNs: 0 });
  writeFileSync(imp.paths.uffdTouchedFile, Buffer.from([1]));

  ctx.jails.seal(imp.paths, 4242);

  expect(readdirSync(imp.paths.runDir).toSorted()).toStrictEqual([
    'firecracker.log',
    'pid',
    'uffd.pid',
    'uffd.sock',
    'uffd.stats',
    'uffd.touched',
  ]);
});

test("#seal refuses a regular file in place of the page handler's socket", async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.uffdSocket, 'planted');

  expect(() => {
    ctx.jails.seal(imp.paths, 4242);
  }).toThrowWithMessage(
    Error,
    `${imp.paths.runDir}: the VM left uffd.sock there; a VM that writes there is compromised`,
  );
});

test('#seal refuses a dir the VM left in run/ and deletes nothing', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.pidFile, '1\n');
  mkdirSync(join(imp.paths.runDir, 'planted', 'deep'), { recursive: true });

  expect(() => {
    ctx.jails.seal(imp.paths, 4242);
  }).toThrowWithMessage(
    Error,
    `${imp.paths.runDir}: the VM left planted there; a VM that writes there is compromised`,
  );

  expect(readdirSync(imp.paths.runDir).toSorted()).toStrictEqual([
    'firecracker.log',
    'pid',
    'planted',
  ]);

  expect(readFileSync(imp.paths.pidFile, 'utf8')).toBe('1\n');
});

test('#seal leaves run/ readable by all when it refuses what the VM left there', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  chmodSync(imp.paths.runDir, 0o700);
  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.pidFile, '1\n');
  mkdirSync(join(imp.paths.runDir, 'planted'));

  expect(() => {
    ctx.jails.seal(imp.paths, 4242);
  }).toThrowWithMessage(
    Error,
    `${imp.paths.runDir}: the VM left planted there; a VM that writes there is compromised`,
  );

  expect(lstatSync(imp.paths.runDir).mode & 0o777).toBe(0o755);
});

test('#seal refuses a FIFO the VM left in run/ and deletes nothing', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.pidFile, '1\n');

  Bun.spawnSync(['mkfifo', join(imp.paths.runDir, 'fifo')]);

  expect(() => {
    ctx.jails.seal(imp.paths, 4242);
  }).toThrowWithMessage(
    Error,
    `${imp.paths.runDir}: the VM left fifo there; a VM that writes there is compromised`,
  );

  expect(readdirSync(imp.paths.runDir).toSorted()).toStrictEqual([
    'fifo',
    'firecracker.log',
    'pid',
  ]);

  expect(readFileSync(imp.paths.pidFile, 'utf8')).toBe('1\n');
});

test('#seal refuses a second link to the log in run/ and deletes nothing', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.pidFile, '1\n');
  linkSync(imp.paths.logFile, join(imp.paths.runDir, 'log-link'));

  expect(() => {
    ctx.jails.seal(imp.paths, 4242);
  }).toThrowWithMessage(
    Error,
    /: the VM left .*log-link.* there; a VM that writes there is compromised$/u,
  );

  expect(readdirSync(imp.paths.runDir).toSorted()).toStrictEqual([
    'firecracker.log',
    'log-link',
    'pid',
  ]);

  expect(readFileSync(imp.paths.pidFile, 'utf8')).toBe('1\n');
});

test('#seal refuses a symlink as the pid file and leaves it unwritten', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const outside = join(ctx.dataDir, 'outside');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(outside, 'untouched');
  symlinkSync(outside, imp.paths.pidFile);

  expect(() => {
    ctx.jails.seal(imp.paths, 4242);
  }).toThrowWithMessage(
    Error,
    `${imp.paths.runDir}: the VM left pid there; a VM that writes there is compromised`,
  );

  expect(lstatSync(imp.paths.pidFile).isSymbolicLink()).toBeTrue();
  expect(readFileSync(outside, 'utf8')).toBe('untouched');
});

test('#prepare sweeps a dir the last VM left in run/', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.pidFile, '1\n');
  mkdirSync(join(imp.paths.runDir, 'planted', 'deep'), { recursive: true });

  await ctx.jails.release('i1');
  await ctx.jails.prepare(plan);

  expect(readdirSync(imp.paths.runDir).toSorted()).toStrictEqual(['firecracker.log', 'pid']);
});

test('#prepare sweeps a FIFO the last VM left in run/', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.pidFile, '1\n');

  Bun.spawnSync(['mkfifo', join(imp.paths.runDir, 'fifo')]);

  await ctx.jails.release('i1');
  await ctx.jails.prepare(plan);

  expect(readdirSync(imp.paths.runDir).toSorted()).toStrictEqual(['firecracker.log', 'pid']);
});

test('#prepare sweeps a second link to the log out of run/', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.pidFile, '1\n');
  linkSync(imp.paths.logFile, join(imp.paths.runDir, 'log-link'));

  await ctx.jails.release('i1');
  await ctx.jails.prepare(plan);

  expect(readdirSync(imp.paths.runDir)).not.toContain('log-link');
  expect(readdirSync(imp.paths.runDir)).toContain('pid');
});

test('#prepare keeps only regular files in run/ after it sweeps what the last VM left', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(imp.paths.pidFile, '1\n');
  mkdirSync(join(imp.paths.runDir, 'planted'));
  symlinkSync('/etc/hostname', join(imp.paths.runDir, 'link'));

  const mkfifo = Bun.spawnSync(['mkfifo', join(imp.paths.runDir, 'fifo')]);

  invariant(mkfifo.exitCode === 0);

  await ctx.jails.release('i1');
  await ctx.jails.prepare(plan);

  expect(readdirSync(imp.paths.runDir)).toSatisfyAll((name: string) =>
    lstatSync(join(imp.paths.runDir, name)).isFile(),
  );
});

test('#prepare sweeps a symlink the last VM left as the pid file', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const plan = { impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] };
  const outside = join(ctx.dataDir, 'outside');

  writeFileSync(imp.paths.disk, '');

  await ctx.jails.prepare(plan);

  writeFileSync(imp.paths.logFile, 'boot\n');
  writeFileSync(outside, 'untouched');
  symlinkSync(outside, imp.paths.pidFile);

  await ctx.jails.release('i1');
  await ctx.jails.prepare(plan);

  expect(readdirSync(imp.paths.runDir)).toStrictEqual(['firecracker.log']);
  expect(readFileSync(outside, 'utf8')).toBe('untouched');
});

test('#sweepRunDir unmounts the jail and empties run/ of what a jailed VM planted', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const outside = join(ctx.dataDir, 'outside');

  writeFileSync(imp.paths.disk, '');
  writeFileSync(outside, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  mkdirSync(join(imp.paths.runDir, 'planted', 'deep'), { recursive: true });
  symlinkSync(outside, imp.paths.pidFile);

  await ctx.jails.sweepRunDir(imp.paths);

  expect(ctx.mounts.mounted).toStrictEqual([]);
  expect(readdirSync(imp.paths.runDir)).toStrictEqual([]);
});

test('#seal passes for an unjailed start after a sweep of what a jailed VM planted', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const outside = join(ctx.dataDir, 'outside');

  writeFileSync(imp.paths.disk, '');
  writeFileSync(outside, '');

  await ctx.jails.prepare({ impId: 'i1', user: ctx.user, paths: imp.paths, readOnlyFiles: [] });

  mkdirSync(join(imp.paths.runDir, 'planted', 'deep'), { recursive: true });
  symlinkSync(outside, imp.paths.pidFile);

  await ctx.jails.sweepRunDir(imp.paths);

  writeFileSync(imp.paths.logFile, 'boot\n');

  ctx.jails.seal(imp.paths, 4242);

  expect(readdirSync(imp.paths.runDir).toSorted()).toStrictEqual(['firecracker.log', 'pid']);
});

test('#setupTemplateFile refuses a template file with a second name', () => {
  const ctx = setupTest();
  const mem = join(ctx.dataDir, 'mem');

  writeFileSync(mem, 'm');
  linkSync(mem, join(ctx.dataDir, 'kept'));

  expect(() => {
    setupTemplateFile(mem);
  }).toThrowWithMessage(Error, `${mem} is not a regular file with one name`);
});

test('#setupTemplateFile makes a template file readable by all', () => {
  const ctx = setupTest();
  const mem = join(ctx.dataDir, 'mem');

  writeFileSync(mem, 'm');
  chmodSync(mem, 0o600);
  setupTemplateFile(mem);

  expect(lstatSync(mem).mode & 0o777).toBe(0o644);
});

test('#prepare leaves the template files of a restore as they were, owned by impd and readable by all', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const vmstate = join(ctx.dataDir, 'template-vmstate');
  const memFile = join(ctx.dataDir, 'template-mem');
  const placeholder = join(ctx.dataDir, 'template-placeholder.ext4');

  for (const file of [vmstate, memFile, placeholder]) {
    writeFileSync(file, 'x');
    setupTemplateFile(file);
  }

  await ctx.jails.prepare({
    impId: 'i1',
    user: ctx.user,
    paths: imp.paths,
    readOnlyFiles: [vmstate, memFile],
    scratchFiles: [{ path: placeholder, sizeFrom: placeholder }],
    isDiskLate: true,
  });

  expect(
    [vmstate, memFile].map((file) => ({
      mode: lstatSync(file).mode & 0o777,
      uid: lstatSync(file).uid,
    })),
  ).toStrictEqual([
    { mode: 0o644, uid: process.getuid?.() ?? 0 },
    { mode: 0o644, uid: process.getuid?.() ?? 0 },
  ]);
});

test('#setupLaunchCommand leaves the template files of a template launch owned by impd and readable by all', async () => {
  const ctx = setupTest();
  const imp = ctx.createImpDir('i1');
  const vmstate = join(ctx.dataDir, 'template-vmstate');
  const memFile = join(ctx.dataDir, 'template-mem');
  const placeholder = join(ctx.dataDir, 'template-placeholder.ext4');

  for (const file of [vmstate, memFile, placeholder]) {
    writeFileSync(file, 'x');
    setupTemplateFile(file);
  }

  await setupLaunchCommand(ctx.jails, {
    vmId: 'v1',
    firecrackerBin: '/usr/local/bin/firecracker',
    paths: imp.paths,
    cgroup: null,
    jail: ctx.user,
    readOnlyFiles: [vmstate, memFile],
    hasPageHandler: false,
    purpose: 'restore',
    template: { placeholderPath: placeholder, memFile },
  });

  expect(
    [vmstate, memFile, placeholder].map((file) => ({
      mode: lstatSync(file).mode & 0o777,
      uid: lstatSync(file).uid,
    })),
  ).toStrictEqual([
    { mode: 0o644, uid: process.getuid?.() ?? 0 },
    { mode: 0o644, uid: process.getuid?.() ?? 0 },
    { mode: 0o644, uid: process.getuid?.() ?? 0 },
  ]);
});
