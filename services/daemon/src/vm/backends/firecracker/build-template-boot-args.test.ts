import { expect, test } from 'bun:test';
import { readAgentFixture } from '@impz/shared/test-utils/read-agent-fixture';
import * as z from 'zod';
import { buildTemplateBootArgs } from './build-template-boot-args';

test('it builds the cmdline the agent reads as a template on x86_64 (agent/internal/contract)', () => {
  expect(buildTemplateBootArgs('x86_64')).toBe(
    z.object({ template_boot_args: z.string() }).parse(readAgentFixture('host/cmdline.json'))
      .template_boot_args,
  );
});

test('it leaves out pci=off and the i8042 options on arm64', () => {
  expect(buildTemplateBootArgs('arm64')).toBe(
    'console=ttyS0 quiet loglevel=5 reboot=k panic=1 root=/dev/vdb rootfstype=squashfs ro init=/imp-agent imp.template=1',
  );
});
