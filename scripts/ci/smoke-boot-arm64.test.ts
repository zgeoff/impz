import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

// The script runs QEMU, which a stand-in on PATH replaces. The stand-in is a shell script that
// prints the console of each boot: the one with root=/dev/vda is the second, the boot that has
// no user disk.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-smoke-boot-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const script = new URL('smoke-boot-arm64.sh', import.meta.url).pathname;

  const stubs = join(directory, 'stubs');
  const summary = join(directory, 'summary.md');

  // modprobe and chmod must never reach this machine
  createStubBin(stubs, 'sudo');

  const runWith = (args: string[], env: Record<string, string>) =>
    Bun.spawnSync([script, ...args], {
      env: {
        PATH: `${stubs}:${process.env['PATH'] ?? ''}`,
        GITHUB_STEP_SUMMARY: summary,
        VHOST_VSOCK_DEVICE: join(directory, 'no-such-device'),
        ...env,
      },
    });

  return {
    stubs,
    summary,
    script,
    readQemuArgv: () =>
      readStubCalls(stubs)
        .filter((call) => call.name === 'qemu-system-aarch64')
        .map((call) => call.argv),
    stubQemu: (firstBoot: string, secondBoot: string) =>
      createStubBin(stubs, 'qemu-system-aarch64', {
        script: [
          '#!/bin/bash',
          'if [[ "$*" == *root=/dev/vda* ]]; then',
          secondBoot,
          'else',
          firstBoot,
          'fi',
          '',
        ].join('\n'),
      }),
    runWith,
    runScript: (env: Record<string, string>) =>
      runWith(['Image-arm64', 'user.ext4', 'system.squashfs'], env),
  };
}

test('it passes when the first boot mounts the user disk and the second powers off, on a runner with no vsock device', () => {
  const ctx = setupTest();

  ctx.stubQemu('echo "boot: user disk mounted"; sleep 30', 'echo "imp-agent: fatal: no user disk"');

  const result = ctx.runScript({});

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.summary, 'utf8').split('\n')).toStrictEqual([
    expect.stringMatching(/no-such-device: not usable on .*, the guest gets no vsock device/u),
    "ok: the console shows 'boot: user disk mounted'",
    'ok: the agent powered the guest off and QEMU exited',
    '',
  ]);

  const [first, second] = ctx.readQemuArgv();

  expect(first).toStrictEqual([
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
    'console=ttyAMA0 loglevel=5 panic=1 root=/dev/vdb rootfstype=squashfs ro init=/imp-agent imp.id=smoke imp.hostname=smoke',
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
  ]);

  expect(second).toStrictEqual([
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
    'console=ttyAMA0 loglevel=5 panic=1 root=/dev/vda rootfstype=squashfs ro init=/imp-agent imp.id=smoke imp.hostname=smoke',
    '-global',
    'virtio-mmio.force-legacy=false',
    '-drive',
    'if=none,id=system,file=system.squashfs,format=raw,readonly=on',
    '-device',
    'virtio-blk-device,drive=system,bus=virtio-mmio-bus.1',
    '-nic',
    'none',
  ]);
});

test('it gives the first boot a vsock device and passes on the agent listening, when the runner has one', () => {
  const ctx = setupTest();

  // the agent listens until the script stops QEMU
  ctx.stubQemu(
    'echo "boot: ready on vsock port 1024"; sleep 30',
    'echo "imp-agent: fatal: no user disk"',
  );

  const result = ctx.runScript({ VHOST_VSOCK_DEVICE: '/dev/null' });

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.summary, 'utf8').split('\n')).toStrictEqual([
    expect.stringMatching(/^\/dev\/null: usable on \S+, the guest gets a vsock device$/u),
    "ok: the console shows 'boot: ready on vsock port'",
    'ok: the agent powered the guest off and QEMU exited',
    '',
  ]);

  expect(ctx.readQemuArgv()[0]?.slice(-2)).toStrictEqual([
    '-device',
    'vhost-vsock-device,guest-cid=3',
  ]);
});

test('it fails when the runner has vsock and the console shows only the user disk line', () => {
  const ctx = setupTest();

  ctx.stubQemu('echo "boot: user disk mounted"', 'echo "imp-agent: fatal: no user disk"');

  const result = ctx.runScript({ VHOST_VSOCK_DEVICE: '/dev/null' });

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    "FAIL: QEMU exited before the console showed 'boot: ready on vsock port'",
  );
});

test('it fails when QEMU exits before the console shows the line', () => {
  const ctx = setupTest();

  ctx.stubQemu('echo "Kernel panic - not syncing"', 'echo "imp-agent: fatal: no user disk"');

  const result = ctx.runScript({});

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    "FAIL: QEMU exited before the console showed 'boot: user disk mounted'",
  );
});

test('it fails when the first boot shows no line within the timeout', () => {
  const ctx = setupTest();

  ctx.stubQemu('sleep 30', 'echo "imp-agent: fatal: no user disk"');

  const result = ctx.runScript({ SMOKE_BOOT_TIMEOUT_S: '1' });

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    "FAIL: no 'boot: user disk mounted' within 1 s",
  );
});

test('it fails when QEMU keeps running after the agent has no user disk', () => {
  const ctx = setupTest();

  ctx.stubQemu('echo "boot: user disk mounted"; sleep 30', 'sleep 30');

  const result = ctx.runScript({ SMOKE_BOOT_TIMEOUT_S: '2' });

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    'FAIL: QEMU still ran 2 s after the agent had no user disk',
  );
});

test('it fails when QEMU exits in the second boot without the agent reporting a failure', () => {
  const ctx = setupTest();

  ctx.stubQemu('echo "boot: user disk mounted"; sleep 30', 'echo "qemu: failed to find romfile"');

  const result = ctx.runScript({});

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.summary, 'utf8')).toContain(
    'FAIL: QEMU exited, but the agent did not report its failure first',
  );
});

test('it refuses a call without the three files', () => {
  const ctx = setupTest();
  const result = ctx.runWith(['Image-arm64'], {});

  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toBe(`usage: ${ctx.script} IMAGE USER_DISK SYSTEM_DRIVE\n`);
});
