import { expect, test } from 'bun:test';
import { buildMockSlotLease } from '../../../test-utils/host-net/build-mock-slot-lease';
import type { TemplateFiles } from '../../../vm/templates/boot-templates';
import { setUpBootLease } from './set-up-boot-lease';

function setupTest() {
  const calls: string[] = [];

  const template = {
    key: 'template-key-one',
    artifactId: 'artifact-1',
    buildId: 'build-1',
    vmstate: '/templates/shape-1/vmstate',
    memFile: '/templates/shape-1/mem',
    hugePages: 'None',
    systemDrivePath: '/images/system.ext4',
    placeholderPath: '/templates/shape-1/placeholder.ext4',
  } as const;

  const deps = {
    releaseTemplate: (released: TemplateFiles) => {
      calls.push(`release ${released.key}`);

      return Promise.resolve();
    },
  };

  const buildSetUp = (failing: readonly string[]) => (purpose: 'template' | 'kernel') => {
    calls.push(`set up ${purpose}`);

    return failing.includes(purpose)
      ? Promise.reject(new Error(`the ${purpose} lease failed`))
      : Promise.resolve(buildMockSlotLease({ leaseId: `${purpose}-lease` }));
  };

  return { calls, template, deps, buildSetUp };
}

test('#setUpBootLease sets a claiming lease up for a template and keeps it', async () => {
  const ctx = setupTest();

  const booting = await setUpBootLease(ctx.deps, { name: 'dev' }, ctx.template, ctx.buildSetUp([]));

  expect({
    template: booting.template,
    lease: booting.lease.leaseId,
    calls: ctx.calls,
  }).toStrictEqual({ template: ctx.template, lease: 'template-lease', calls: ['set up template'] });
});

test('#setUpBootLease sets the kernel lease up when no template is held', async () => {
  const ctx = setupTest();

  const booting = await setUpBootLease(ctx.deps, { name: 'dev' }, null, ctx.buildSetUp([]));

  expect({
    template: booting.template,
    lease: booting.lease.leaseId,
    calls: ctx.calls,
  }).toStrictEqual({ template: null, lease: 'kernel-lease', calls: ['set up kernel'] });
});

test('#setUpBootLease lets the template go and sets the kernel lease up when the template lease fails', async () => {
  const ctx = setupTest();

  const booting = await setUpBootLease(
    ctx.deps,
    { name: 'dev' },
    ctx.template,
    ctx.buildSetUp(['template']),
  );

  expect({
    template: booting.template,
    lease: booting.lease.leaseId,
    calls: ctx.calls,
  }).toStrictEqual({
    template: null,
    lease: 'kernel-lease',
    calls: ['set up template', 'release template-key-one', 'set up kernel'],
  });
});

test('#setUpBootLease throws the kernel lease failure that follows a template lease failure', async () => {
  const ctx = setupTest();

  await expect(
    setUpBootLease(ctx.deps, { name: 'dev' }, ctx.template, ctx.buildSetUp(['template', 'kernel'])),
  ).rejects.toThrowWithMessage(Error, 'the kernel lease failed');
});
