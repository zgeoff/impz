import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { z } from 'zod';
import { buildImpzProgram } from '../src/test-utils/build-impz-program';
import { startPulumiProject } from '../src/test-utils/start-pulumi-project';

const isPulumiMissing = Bun.which('pulumi') === null;

async function setupTest() {
  const impd = await startTestImpd({ env: { IMP_IDENTITY_ISSUER: 'examplehost' } });

  onTestFinished(impd.stop);

  await impd.seedImage('base');

  await createReadyImp(impd.client, { name: 'worker', image: 'base' });

  const project = await startPulumiProject('');

  onTestFinished(project.remove);

  return {
    impd,
    project,
    writeBody: (body: string) =>
      project.writeProgram(buildImpzProgram({ url: impd.url, token: TEST_TOKEN, body })),
    networkBody: `
const net = new impz.Network('backend', { name: 'backend' }, opts);
new impz.NetworkMember('worker-backend', { network: net.name, imp: 'worker' }, opts);
`,
    buildTemplateBody: (trigger: string): string => `
new impz.Template('toolchain', { name: 'toolchain', imp: 'worker', triggers: ['${trigger}'] }, opts);
`,
    countCalls: (procedure: string) =>
      impd.calls.filter((call) => call.procedure === procedure).length,
  };
}

test.skipIf(isPulumiMissing)(
  'it creates a network and joins an imp to it as declared',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(ctx.networkBody);

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const again = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const networks = await ctx.impd.client.networks.list();

    expect(up.exitCode).toBe(0);
    expect(again.stdout).toContain('4 unchanged');

    expect(networks.map((network) => [network.name, network.imps])).toStrictEqual([
      ['backend', ['worker']],
    ]);
  },
);

test.skipIf(isPulumiMissing)(
  'it shows a network and a member that were removed outside pulumi on refresh',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(ctx.networkBody);
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.impd.client.networks.leave({ network: 'backend', name: 'worker' });

    const memberRefresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);

    await ctx.impd.client.networks.remove({ name: 'backend' });

    const networkRefresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);
    const preview = await ctx.project.run(['preview', '--diff']);

    expect(memberRefresh.stdout).toContain('NetworkMember');
    expect(networkRefresh.stdout).toContain('Network');
    expect(preview.stdout).toContain('+ impz:index:Network');
    expect(preview.stdout).toContain('+ impz:index:NetworkMember');
  },
);

test.skipIf(isPulumiMissing)('it fails the create of an alias that already exists', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.images.alias({ alias: 'stable', image: 'base' });
  await ctx.writeBody(`new impz.ImageAlias('stable', { alias: 'stable', image: 'base' }, opts);`);

  const up = await ctx.project.run(['up', '--yes', '--skip-preview']);

  expect(up.exitCode).not.toBe(0);
  expect(up.stdout + up.stderr).toContain('images.alias with CONFLICT');
});

test.skipIf(isPulumiMissing)(
  'it creates an alias, and shows one that was removed outside pulumi on refresh',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(`new impz.ImageAlias('stable', { alias: 'stable', image: 'base' }, opts);`);

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const images = await ctx.impd.client.images.list();

    await ctx.impd.client.images.unalias({ alias: 'stable' });

    const refresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);
    const preview = await ctx.project.run(['preview', '--diff']);

    expect(up.exitCode).toBe(0);
    expect(images.find((image) => image.name === 'base')?.aliases).toStrictEqual(['stable']);
    expect(refresh.stdout).toContain('ImageAlias');
    expect(preview.stdout).toContain('+ impz:index:ImageAlias');
  },
);

test.skipIf(isPulumiMissing)(
  'it shows an alias that was moved to another image outside pulumi on refresh',
  async () => {
    const ctx = await setupTest();

    await ctx.impd.seedImage('next');
    await ctx.writeBody(`new impz.ImageAlias('stable', { alias: 'stable', image: 'base' }, opts);`);
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.impd.client.images.alias({ alias: 'stable', image: 'next' });

    const refresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);
    const preview = await ctx.project.run(['preview', '--diff']);
    const state = await ctx.project.run(['stack', 'export']);

    const resourceSchema = z.object({
      type: z.string(),
      inputs: z.record(z.string(), z.unknown()).optional(),
      outputs: z.record(z.string(), z.unknown()).optional(),
    });

    const exportSchema = z.object({ deployment: z.object({ resources: z.array(resourceSchema) }) });
    const exported = exportSchema.parse(JSON.parse(state.stdout));

    const aliasResource = exported.deployment.resources.find(
      (resource) => resource.type === 'impz:index:ImageAlias',
    );

    expect(refresh.exitCode).toBe(0);
    expect(refresh.stdout).toContain('ImageAlias');
    expect(preview.stdout).toContain('~ impz:index:ImageAlias');
    expect(aliasResource?.inputs?.['image']).toBe('next');
    expect(aliasResource?.outputs?.['image']).toBe('next');
  },
);

test.skipIf(isPulumiMissing)(
  'it copies the disk of an imp into a template, and copies again only when the triggers change',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(ctx.buildTemplateBody('v1'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.project.run(['up', '--yes', '--skip-preview']);

    const copiesAfterTwoUps = ctx.countCalls('images/addStream');

    await ctx.writeBody(ctx.buildTemplateBody('v2'));

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const images = await ctx.impd.client.images.list();

    expect(up.exitCode).toBe(0);
    expect(copiesAfterTwoUps).toBe(1);
    expect(ctx.countCalls('images/addStream')).toBe(2);
    expect(images.filter((image) => image.name === 'toolchain')).toHaveLength(1);
  },
);

test.skipIf(isPulumiMissing)(
  'it shows a template that was deleted outside pulumi on refresh',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(ctx.buildTemplateBody('v1'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.impd.client.images.remove({ name: 'toolchain' });

    const refresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);
    const preview = await ctx.project.run(['preview', '--diff']);

    expect(refresh.stdout).toContain('Template');
    expect(preview.stdout).toContain('+ impz:index:Template');
  },
);

test.skipIf(isPulumiMissing)(
  'it returns the trust document of impd from getIdentityJwks',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(`
const trust = impz.getIdentityJwksOutput({ provider: host });
export const document = trust.document;
`);

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const output = await ctx.project.run(['stack', 'output', 'document', '--json']);
    const document = await ctx.impd.client.identity.jwks();

    expect(up.exitCode).toBe(0);
    expect(JSON.parse(output.stdout)).toStrictEqual(structuredClone(document));
  },
);
