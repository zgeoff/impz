import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '../start-test-impd';
import type { TestExec } from '../types';

async function setupTest() {
  const runs: TestExec[] = [];

  const impd = await startTestImpd({
    guest: {
      exec: async (run) => {
        runs.push(run);
        run.stdout.write(`${run.imp} run ${runs.length}\n`);

        await once(run.closed, 'abort');

        return { code: 0 };
      },
    },
  });

  onTestFinished(impd.stop);

  await impd.seedImage('base');

  await createReadyImp(impd.client, { name: 'box', image: 'base' });

  return { client: impd.client, runs };
}

test('it restarts only the services defined when the checkpoint was taken', async () => {
  const ctx = await setupTest();

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['serve'] } });
  await ctx.client.checkpoints.create({ name: 'box', label: 'before', waitSeconds: 25 });
  await ctx.client.services.remove({ name: 'box', service: 'web' });
  await ctx.client.services.add({ name: 'box', service: { name: 'jobs', argv: ['work'] } });
  await ctx.client.checkpoints.restore({ name: 'box', checkpoint: 'before', waitSeconds: 25 });

  expect(ctx.runs.map((run) => [run.argv, run.closed.aborted])).toStrictEqual([
    [['serve'], true],
    [['work'], true],
    [['serve'], false],
  ]);
});

test('it discards log writes made after the restored checkpoint', async () => {
  const ctx = await setupTest();

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['serve'] } });
  await ctx.client.checkpoints.create({ name: 'box', label: 'before', waitSeconds: 25 });
  await ctx.client.services.restart({ name: 'box', service: 'web' });
  await ctx.client.checkpoints.restore({ name: 'box', checkpoint: 'before', waitSeconds: 25 });

  const logs = await ctx.client.services.logs({ name: 'box', service: 'web', lines: 10 });
  const events = await Array.fromAsync(logs);

  expect(events).toStrictEqual([{ type: 'log', service: 'web', text: 'box run 1\nbox run 3\n' }]);
});

test('it copies service logs and starts independent services in a disk fork', async () => {
  const ctx = await setupTest();

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['serve'] } });
  await ctx.client.imps.fork({ source: 'box', name: 'copy', waitSeconds: 25 });
  await ctx.client.services.remove({ name: 'box', service: 'web' });

  const logs = await ctx.client.services.logs({ name: 'copy', service: 'web', lines: 10 });
  const events = await Array.fromAsync(logs);

  expect(events).toStrictEqual([{ type: 'log', service: 'web', text: 'box run 1\ncopy run 2\n' }]);
  expect(ctx.runs.map((run) => run.closed.aborted)).toStrictEqual([true, false]);
});

test('it starts a checkpoint fork with the services removed since capture', async () => {
  const ctx = await setupTest();

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['serve'] } });
  await ctx.client.checkpoints.create({ name: 'box', label: 'before', waitSeconds: 25 });
  await ctx.client.services.remove({ name: 'box', service: 'web' });

  await ctx.client.imps.fork({
    source: 'box',
    name: 'copy',
    checkpoint: 'before',
    waitSeconds: 25,
  });

  expect(ctx.runs.map((run) => run.imp)).toStrictEqual(['box', 'copy']);
});

test('it ends a sleeping service when its disk is removed', async () => {
  const ctx = await setupTest();

  await ctx.client.services.add({ name: 'box', service: { name: 'web', argv: ['serve'] } });
  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });
  await ctx.client.imps.remove({ name: 'box', waitSeconds: 25 });

  expect(ctx.runs[0]?.closed.aborted).toBeTrue();
});
