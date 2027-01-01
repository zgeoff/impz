import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMockHostIdentity } from '../../../test-utils/vm/build-mock-host-identity';
import { buildSnapshotIdentity } from '../saved-memory/snapshot-meta';
import { readColdBootReason } from './read-cold-boot-reason';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-cold-boot-reason-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directoryPath: directory };
}

test('#readColdBootReason loads a snapshot on a host with the same identity', () => {
  const ctx = setupTest();
  const drive = join(ctx.directoryPath, 'drive.squashfs');

  writeFileSync(drive, 'drive');

  const host = buildMockHostIdentity({ systemDrivePath: drive });

  expect(readColdBootReason({ ...host, agentVersion: '0.1.0' }, host)).toBeNull();
});

test('#readColdBootReason loads a snapshot from another guest kernel and drive', () => {
  const ctx = setupTest();
  const drive = join(ctx.directoryPath, 'drive.squashfs');

  writeFileSync(drive, 'drive');

  const host = buildMockHostIdentity({ systemDrivePath: drive });

  expect(
    readColdBootReason({ ...host, guestKernel: 'old-kernel', systemDrive: 'old-drive' }, host),
  ).toBeNull();
});

test.each([
  [
    'firecrackerVersion',
    { firecrackerVersion: 'v1.16.0' },
    'firecrackerVersion changed (v1.16.0 → v1.17.0)',
  ],
  [
    'snapshotVersion',
    { snapshotVersion: 'v11.0.0' },
    'snapshotVersion changed (v11.0.0 → v12.0.0)',
  ],
  ['hostKernel', { hostKernel: '6.1.0' }, 'hostKernel changed (6.1.0 → 6.6.87)'],
  ['cpuModel', { cpuModel: 'Other CPU' }, 'the CPU changed (Other CPU → Test CPU)'],
  [
    'cpuFlags',
    { cpuFlags: 'other-flags' },
    'the CPU changed (Test CPU flags other-flags → Test CPU flags test-flags)',
  ],
])('#readColdBootReason boots cold when the %s changed', (_key, change, reason) => {
  const ctx = setupTest();
  const drive = join(ctx.directoryPath, 'drive.squashfs');

  writeFileSync(drive, 'drive');

  const host = buildMockHostIdentity({
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.6.87',
    cpuModel: 'Test CPU',
    cpuFlags: 'test-flags',
    systemDrivePath: drive,
  });

  expect(readColdBootReason({ ...host, ...change }, host)).toBe(reason);
});

test('#readColdBootReason boots cold when the drive the snapshot names is gone', () => {
  const ctx = setupTest();

  const host = buildMockHostIdentity({
    systemDrivePath: join(ctx.directoryPath, 'drive.squashfs'),
  });

  expect(
    readColdBootReason(
      {
        ...host,
        systemDrive: 'abcdef0123456789',
        systemDrivePath: join(ctx.directoryPath, 'gone'),
      },
      host,
    ),
  ).toBe('its agent drive abcdef012345 is gone');
});

test('#readColdBootReason boots cold a snapshot that names no drive', () => {
  const host = buildMockHostIdentity();

  const snapshot = {
    firecrackerVersion: host.firecrackerVersion,
    snapshotVersion: host.snapshotVersion,
    hostKernel: host.hostKernel,
    guestKernel: host.guestKernel,
    systemDrive: host.systemDrive,
  };

  expect(readColdBootReason(snapshot, host)).toBe('the snapshot is from an older impd');
});

test('#readColdBootReason boots cold a snapshot from another IPv6 prefix', () => {
  const ctx = setupTest();
  const drive = join(ctx.directoryPath, 'drive.squashfs');

  writeFileSync(drive, 'drive');

  const host = buildMockHostIdentity({
    systemDrivePath: drive,
    ipv6Prefix: 'fd12:3456:789a::/64',
  });

  expect(readColdBootReason({ ...host, ipv6Prefix: 'fd00:1::/64' }, host)).toBe(
    'the IPv6 prefix changed (fd00:1::/64 → fd12:3456:789a::/64)',
  );
});

test('#readColdBootReason boots cold the snapshot of a guest on a host tap from another IMP_SUBNET', () => {
  const ctx = setupTest();
  const drive = join(ctx.directoryPath, 'drive.squashfs');

  writeFileSync(drive, 'drive');

  const host = buildMockHostIdentity({ systemDrivePath: drive, subnet: '10.77.0.0/16' });

  expect(readColdBootReason({ ...host, subnet: '10.66.0.0/16' }, host)).toBe(
    'IMP_SUBNET changed (10.66.0.0/16 → 10.77.0.0/16)',
  );
});

test('#readColdBootReason boots cold a snapshot with a prefix on a host with IPv6 off', () => {
  const ctx = setupTest();
  const drive = join(ctx.directoryPath, 'drive.squashfs');

  writeFileSync(drive, 'drive');

  const host = buildMockHostIdentity({ systemDrivePath: drive, ipv6Prefix: null });

  expect(readColdBootReason({ ...host, ipv6Prefix: 'fd12:3456:789a::/64' }, host)).toBe(
    'the IPv6 prefix changed (fd12:3456:789a::/64 → off)',
  );
});

test.each([
  ['no prefix', null],
  ['a prefix left out by an older impd', undefined],
])('#readColdBootReason loads a snapshot with %s on a host with IPv6', (_label, ipv6Prefix) => {
  const ctx = setupTest();
  const drive = join(ctx.directoryPath, 'drive.squashfs');

  writeFileSync(drive, 'drive');

  const host = buildMockHostIdentity({
    systemDrivePath: drive,
    ipv6Prefix: 'fd12:3456:789a::/64',
  });

  expect(readColdBootReason({ ...host, ipv6Prefix }, host)).toBeNull();
});

test.each([
  ['written by an arm64 guest', { arch: 'arm64' }, 'x86_64', 'arm64 → x86_64'],
  ['written by an x86_64 guest', { arch: 'x86_64' }, 'arm64', 'x86_64 → arm64'],
  ['written before guest architectures', {}, 'arm64', 'x86_64 → arm64'],
] as const)(
  '#readColdBootReason boots cold a snapshot %s on a host of another architecture, when it holds no CPU identity',
  (_label, snapshotArch, hostArch, change) => {
    const ctx = setupTest();
    const drive = join(ctx.directoryPath, 'drive.squashfs');

    writeFileSync(drive, 'drive');

    const host = buildMockHostIdentity({ arch: hostArch, systemDrivePath: drive });
    const { arch: _arch, cpuModel: _model, cpuFlags: _flags, ...snapshot } = host;

    expect(readColdBootReason({ ...snapshot, ...snapshotArch }, host)).toBe(
      `the guest architecture changed (${change})`,
    );
  },
);

test('#readColdBootReason boots cold the snapshot of a VM that had no identity', () => {
  const host = buildMockHostIdentity();
  const identity = buildSnapshotIdentity(null, host);

  expect(readColdBootReason(identity, host)).toBe('the snapshot is from an older impd');
});

test.each([
  [
    'named like a flags change',
    { cpuModel: 'flags abc' },
    'the CPU changed (flags abc → Test CPU)',
  ],
  ['recorded as empty', { cpuModel: '' }, 'the CPU changed ( → Test CPU)'],
  [
    'recorded as empty flags',
    { cpuFlags: '' },
    'the CPU changed (Test CPU flags → Test CPU flags test-flags)',
  ],
])('#readColdBootReason boots cold a CPU %s', (_label, change, reason) => {
  const ctx = setupTest();
  const drive = join(ctx.directoryPath, 'drive.squashfs');

  writeFileSync(drive, 'drive');

  const host = buildMockHostIdentity({
    systemDrivePath: drive,
    cpuModel: 'Test CPU',
    cpuFlags: 'test-flags',
  });

  expect(readColdBootReason({ ...host, agentVersion: '0.1.0', ...change }, host)).toBe(reason);
});
