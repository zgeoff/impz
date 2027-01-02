import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

// The script runs QEMU, socat and bun, which stand-ins on PATH replace. The socat stand-in
// leaves a flag file that the QEMU stand-in can wait for, as the agent waits for the request.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-smoke-boot-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const script = new URL('smoke-boot-arm64.sh', import.meta.url).pathname;

  const stubs = join(directory, 'stubs');
  const summary = join(directory, 'summary.md');
  const flag = join(directory, 'shutdown-requested');

  // modprobe and setfacl must never reach this machine
  createStubBin(stubs, 'sudo');
  createStubBin(stubs, 'bun');
  createStubBin(stubs, 'socat', { script: `#!/bin/bash\ncat > /dev/null\ntouch '${flag}'\n` });

  const runWith = (args: string[], env: Record<string, string>) =>
    Bun.spawnSync([script, ...args], {
      env: {
        PATH: `${stubs}:${process.env['PATH'] ?? ''}`,
        GITHUB_STEP_SUMMARY: summary,
        VHOST_VSOCK_DEVICE: join(directory, 'no-such-device'),
        SMOKE_BOOT_POLL_S: '0.05',
        ...env,
      },
    });

  // The stand-in for sudo prints the ACL that getfacl would, and keeps the ACL that setfacl is given on stdin.
  const stubAcl = (acl: string) => {
    const restored = join(directory, 'restored-acl');

    createStubBin(stubs, 'sudo', {
      script: [
        '#!/bin/bash',
        `if [ "$2" = getfacl ]; then cat <<'EOF'`,
        acl,
        'EOF',
        'fi',
        `if [ "$2" = setfacl ] && [ "$3" = --set-file=- ]; then cat > '${restored}'; fi`,
        '',
      ].join('\n'),
    });

    return restored;
  };

  // The stub forwards SIGTERM only to its child. Replace the shell so the sleeper gets it.
  const stayRunning = 'exec sleep 30';

  return {
    stubAcl,
    ext4Line: 'echo "imp-agent: boot: user disk mounted"',
    fatalLine: 'echo "imp-agent: fatal: vsock listen: address family not supported"',
    stayRunning,
    readyAndRunning: ['echo "boot: ready on vsock port 1024"', stayRunning].join('\n'),
    stubs,
    summary,
    flag,
    script,
    readCalls: (name: string) => readStubCalls(stubs).filter((call) => call.name === name),
    stubQemu: (console: string) =>
      createStubBin(stubs, 'qemu-system-aarch64', { script: `#!/bin/bash\n${console}\n` }),
    runWith,
    runScript: (env: Record<string, string>) =>
      runWith(['Image-arm64', 'user.ext4', 'system.squashfs'], env),
  };
}

test('it passes on a runner with no vsock device when the guest mounts the user disk, the agent fails to listen and QEMU exits with status 0', () => {
  const ctx = setupTest();

  ctx.stubQemu([ctx.ext4Line, ctx.fatalLine].join('\n'));

  const result = ctx.runScript({});

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.summary, 'utf8').split('\n')).toStrictEqual([
    expect.stringMatching(/no-such-device: not usable on .*, the guest gets no vsock device/u),
    "ok: the console shows 'boot: user disk mounted'",
    'ok: the agent ended the guest and QEMU exited with status 0',
    '',
  ]);

  expect(ctx.readCalls('qemu-system-aarch64').map((call) => call.argv)).toStrictEqual([
    [
      '-M',
      'virt',
      '-cpu',
      'max',
      '-smp',
      '2',
      '-m',
      '1024',
      '-nographic',
      '-no-reboot',
      '-kernel',
      'Image-arm64',
      '-append',
      'console=ttyAMA0 loglevel=7 panic=1 root=/dev/vdb rootfstype=squashfs ro init=/imp-agent imp.id=smoke imp.hostname=smoke',
      '-global',
      'virtio-mmio.force-legacy=false',
      '-drive',
      'if=none,id=user,file=user.ext4,format=raw',
      '-device',
      'virtio-blk-device,drive=user,bus=virtio-mmio-bus.0',
      '-drive',
      'if=none,id=system,file=system.squashfs,format=raw,readonly=on',
      '-device',
      'virtio-blk-device,drive=system,bus=virtio-mmio-bus.1',
      '-netdev',
      'user,id=net0',
      '-device',
      'virtio-net-device,netdev=net0,bus=virtio-mmio-bus.2',
    ],
  ]);

  expect(ctx.readCalls('socat')).toStrictEqual([]);
});

test('it gives the guest a vsock device, sends the shutdown request once the agent listens, and passes when QEMU then exits with status 0', () => {
  const ctx = setupTest();

  // the agent powers off only after the request comes in
  ctx.stubQemu(
    [
      'echo "boot: ready on vsock port 1024"',
      `until [ -e '${ctx.flag}' ]; do sleep 0.1; done`,
      'echo "powering off"',
    ].join('\n'),
  );

  const result = ctx.runScript({ VHOST_VSOCK_DEVICE: '/dev/null' });

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.summary, 'utf8').split('\n')).toStrictEqual([
    expect.stringMatching(/^\/dev\/null: usable on \S+, the guest gets a vsock device$/u),
    "ok: the console shows 'boot: ready on vsock port'",
    'ok: the agent took the shutdown request',
    'ok: the agent ended the guest and QEMU exited with status 0',
    '',
  ]);

  expect(ctx.readCalls('qemu-system-aarch64')[0]?.argv.slice(-2)).toStrictEqual([
    '-device',
    'vhost-vsock-device,guest-cid=3',
  ]);

  expect(ctx.readCalls('socat').map((call) => call.argv)).toStrictEqual([
    ['-t', '10', '-', 'VSOCK-CONNECT:3:1024'],
  ]);

  expect(ctx.readCalls('bun').map((call) => call.argv.slice(-2))).toStrictEqual([
    ['--silent', 'ci:write-shutdown-request'],
  ]);
});

test('it fails when the agent takes no shutdown request', () => {
  const ctx = setupTest();

  createStubBin(ctx.stubs, 'socat', { script: '#!/bin/bash\nexit 1\n' });

  ctx.stubQemu(ctx.readyAndRunning);

  const result = ctx.runScript({ VHOST_VSOCK_DEVICE: '/dev/null' });

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    'FAIL: the agent took no shutdown request on vsock port 1024',
  );
});

test('it fails when QEMU exits with a status other than 0', () => {
  const ctx = setupTest();

  ctx.stubQemu([ctx.ext4Line, ctx.fatalLine, 'exit 3'].join('\n'));

  const result = ctx.runScript({});

  expect(result.exitCode).toBe(1);
  expect(readFileSync(ctx.summary, 'utf8')).toContain('FAIL: QEMU exited with status 3');
});

test('it fails when QEMU exits with status 0 without the agent reporting why it ended the guest', () => {
  const ctx = setupTest();

  ctx.stubQemu([ctx.ext4Line, 'echo "qemu: guest reset"'].join('\n'));

  const result = ctx.runScript({});

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    "FAIL: QEMU exited, but the console never showed 'powering off|fatal: vsock listen'",
  );
});

test('it fails when QEMU exits before the console shows the mount', () => {
  const ctx = setupTest();

  ctx.stubQemu('echo "Kernel panic - not syncing"');

  const result = ctx.runScript({});

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    "FAIL: QEMU exited before the console showed 'boot: user disk mounted'",
  );
});

test('it fails when the console shows no mount within the timeout', () => {
  const ctx = setupTest();

  ctx.stubQemu(ctx.stayRunning);

  const result = ctx.runScript({ SMOKE_BOOT_TIMEOUT_S: '2' });

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    "FAIL: no 'boot: user disk mounted' within 2 s",
  );
});

test('it fails on a runner with no vsock device when the guest stays up after the mount', () => {
  const ctx = setupTest();

  ctx.stubQemu([ctx.ext4Line, ctx.readyAndRunning].join('\n'));

  const result = ctx.runScript({ SMOKE_BOOT_TIMEOUT_S: '2' });

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    'FAIL: QEMU still ran 2 s after the boot marker',
  );
});

test('it fails when a panic comes late, just before QEMU exits with status 0', () => {
  const ctx = setupTest();

  ctx.stubQemu(
    [
      ctx.ext4Line,
      ctx.fatalLine,
      'until grep -q "ok: the console shows" "$GITHUB_STEP_SUMMARY"; do :; done',
      'echo "Kernel panic - not syncing: Attempted to kill init!"',
    ].join('\n'),
  );

  const result = ctx.runScript({});

  expect(result.exitCode).toBe(1);
  expect(readFileSync(ctx.summary, 'utf8')).toContain('FAIL: the console shows a kernel panic');
});

test('it fails when a panic after the mount ends QEMU with status 0', () => {
  const ctx = setupTest();

  ctx.stubQemu([ctx.ext4Line, ctx.fatalLine, 'echo "Attempted to kill init!"'].join('\n'));

  const result = ctx.runScript({});

  expect(result.exitCode).toBe(1);
  expect(readFileSync(ctx.summary, 'utf8')).toContain('FAIL: the console shows a kernel panic');
});

test('it fails when a panic follows the shutdown request and QEMU exits with status 0', () => {
  const ctx = setupTest();

  ctx.stubQemu(
    [
      'echo "boot: ready on vsock port 1024"',
      `until [ -e '${ctx.flag}' ]; do sleep 0.1; done`,
      'echo "powering off"',
      'echo "Kernel panic - not syncing: Attempted to kill init!"',
    ].join('\n'),
  );

  const result = ctx.runScript({ VHOST_VSOCK_DEVICE: '/dev/null' });

  expect(result.exitCode).toBe(1);
  expect(readFileSync(ctx.summary, 'utf8')).toContain('FAIL: the console shows a kernel panic');
});

test('it fails when QEMU keeps running after the shutdown request', () => {
  const ctx = setupTest();

  ctx.stubQemu(ctx.readyAndRunning);

  const result = ctx.runScript({ VHOST_VSOCK_DEVICE: '/dev/null', SMOKE_BOOT_TIMEOUT_S: '2' });

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    'FAIL: QEMU still ran 2 s after the boot marker',
  );
});

test.skipIf(process.getuid?.() === 0)(
  'it gives only this user access to a vsock device it cannot open, and puts the whole ACL back on exit',
  () => {
    const ctx = setupTest();
    const acl = ['user::rw-', 'group::rw-', 'other::---'].join('\n');
    const restored = ctx.stubAcl(acl);

    ctx.stubQemu([ctx.ext4Line, ctx.fatalLine].join('\n'));

    // a device that only root opens, and that a stand-in for sudo cannot change
    const result = ctx.runScript({ VHOST_VSOCK_DEVICE: '/dev/mem' });
    const user = userInfo().username;

    expect(result.exitCode).toBe(0);

    expect(ctx.readCalls('sudo').map((call) => call.argv)).toStrictEqual([
      ['-n', 'modprobe', 'vhost_vsock'],
      ['-n', 'getfacl', '-c', '-p', '/dev/mem'],
      ['-n', 'setfacl', '-m', `u:${user}:rw`, '/dev/mem'],
      ['-n', 'setfacl', '--set-file=-', '/dev/mem'],
    ]);

    expect(readFileSync(restored, 'utf8')).toBe(`${acl}\n`);
  },
);

test.skipIf(process.getuid?.() === 0)(
  'it restores the user entry, the group entry and the mask that a device had, whole',
  () => {
    const ctx = setupTest();
    const user = userInfo().username;

    // the entries that a setfacl -m of the user's entry would leave with the group's write access
    const acl = ['user::rw-', `user:${user}:r--`, 'group::rw-', 'mask::r--', 'other::---'].join(
      '\n',
    );

    const restored = ctx.stubAcl(acl);

    ctx.stubQemu([ctx.ext4Line, ctx.fatalLine].join('\n'));

    const result = ctx.runScript({ VHOST_VSOCK_DEVICE: '/dev/mem' });

    expect(result.exitCode).toBe(0);
    expect(readFileSync(restored, 'utf8')).toBe(`${acl}\n`);
  },
);

test('it refuses a call without the three files', () => {
  const ctx = setupTest();
  const result = ctx.runWith(['Image-arm64'], {});

  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toBe(`usage: ${ctx.script} IMAGE USER_DISK SYSTEM_DRIVE\n`);
});
