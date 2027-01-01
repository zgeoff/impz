import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpID } from '../../core/tables/types';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { readVmIdentity, writeVmIdentity } from '../../vm/sleep/vm-identity';
import { buildProgramDrivers } from './build-program-drivers';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {});

  const drivers = buildProgramDrivers(harness.db, (id) => buildTestVmPaths(harness.dataDir, id));

  return Object.assign(harness, { drivers });
}

test('#checkFeature answers with a refusal for an agent that is too old', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.5.0' });

  expect(ctx.drivers.checkFeature(toTagged<ImpID>(imp.id), 'outer-exec')).toMatchObject({
    kind: 'refused',
    code: 'AGENT_OUTDATED',
  });
});

test('#checkFeature answers with null for an agent that has the feature', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '99.0.0' });

  expect(ctx.drivers.checkFeature(toTagged<ImpID>(imp.id), 'outer-exec')).toBeNull();
});
