import { expect, test } from 'bun:test';
import { readAgentFixture } from '@impz/shared/test-utils/read-agent-fixture';
import * as z from 'zod';
import { buildMockHostIdentity } from '../../test-utils/vm/build-mock-host-identity';
import { buildTemplateBootArgs, buildTemplateKey } from './build-template-key';

test('#buildTemplateBootArgs builds the cmdline the agent reads as a template on x86_64 (agent/internal/contract)', () => {
  expect(buildTemplateBootArgs('x86_64')).toBe(
    z.object({ template_boot_args: z.string() }).parse(readAgentFixture('host/cmdline.json'))
      .template_boot_args,
  );
});

test('#buildTemplateBootArgs leaves out pci=off and the i8042 options on arm64', () => {
  expect(buildTemplateBootArgs('arm64')).toBe(
    'console=ttyS0 quiet loglevel=5 reboot=k panic=1 root=/dev/vdb rootfstype=squashfs ro init=/imp-agent imp.template=1',
  );
});

test('#buildTemplateKey gives a fixed key for a fixed identity, so a change to the boot args changes it', () => {
  const identity = buildMockHostIdentity({
    firecrackerVersion: 'v1.0.0',
    snapshotVersion: 'v1.0.0',
    hostKernel: '6.1.0',
    guestKernel: 'guest-kernel',
    systemDrive: 'system-drive',
    cpuModel: 'cpu-model',
    cpuFlags: 'cpu-flags',
  });

  expect(buildTemplateKey(identity, { vcpus: 1, memoryMib: 512 })).toBe(
    '31a2abfed937cb01e1d7c2ba8bba0c76c836f0808e95263d22c7cc3528cf4dc1',
  );
});

test('#buildTemplateKey changes with each thing a restore inherits', () => {
  const identity = buildMockHostIdentity();
  const shape = { vcpus: 1, memoryMib: 512 };

  const keys = [
    buildTemplateKey(identity, shape),
    buildTemplateKey({ ...identity, guestKernel: `${identity.guestKernel}-other` }, shape),
    buildTemplateKey({ ...identity, systemDrive: `${identity.systemDrive}-other` }, shape),
    buildTemplateKey(
      { ...identity, firecrackerVersion: `${identity.firecrackerVersion}-other` },
      shape,
    ),
    buildTemplateKey({ ...identity, snapshotVersion: `${identity.snapshotVersion}-other` }, shape),
    buildTemplateKey({ ...identity, hostKernel: `${identity.hostKernel}-other` }, shape),
    buildTemplateKey({ ...identity, cpuModel: `${identity.cpuModel}-other` }, shape),
    buildTemplateKey({ ...identity, cpuFlags: `${identity.cpuFlags}-other` }, shape),
    buildTemplateKey({ ...identity, arch: 'arm64' }, shape),
    buildTemplateKey(identity, { ...shape, vcpus: 2 }),
    buildTemplateKey(identity, { ...shape, memoryMib: 1024 }),
    buildTemplateKey(identity, { ...shape, hugePages: '2M' }),
  ];

  expect(new Set(keys).size).toBe(keys.length);
});

test('#buildTemplateKey keeps the key of a shape on host pages when it names them', () => {
  const identity = buildMockHostIdentity();

  expect(buildTemplateKey(identity, { vcpus: 1, memoryMib: 512, hugePages: 'None' })).toBe(
    buildTemplateKey(identity, { vcpus: 1, memoryMib: 512 }),
  );
});

test('#buildTemplateKey keeps the key when only the drive path changes', () => {
  const identity = buildMockHostIdentity();
  const shape = { vcpus: 1, memoryMib: 512 };

  expect(buildTemplateKey({ ...identity, systemDrivePath: '/elsewhere' }, shape)).toBe(
    buildTemplateKey(identity, shape),
  );
});
