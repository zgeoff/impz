import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { listImps } from '../../platform/db/list-imps';
import { getStubPid } from './get-stub-pid';
import { readBrokenInvariants } from './read-broken-invariants';

test('#readBrokenInvariants finds nothing wrong with a running imp and its VM', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');
  await harness.imps.createImp({ name: 'dev' });

  const broken = await readBrokenInvariants(harness, true);

  expect(broken).toStrictEqual([]);
});

test('#readBrokenInvariants reports a VM that runs for no running imp', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const pid = harness.fake.spawnOrphan();

  const broken = await readBrokenInvariants(harness, true);

  expect(broken).toStrictEqual([`VM ${String(pid)} runs for no running imp`]);
});

test('#readBrokenInvariants reports a running imp whose VM died once liveness ran', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');
  await harness.imps.createImp({ name: 'dev' });

  const [imp] = await listImps(harness.db);

  invariant(typeof imp?.vmId === 'string');

  harness.fake.alive.delete(getStubPid(harness.fake, imp));

  const broken = await readBrokenInvariants(harness, true);

  expect(broken).toStrictEqual(['dev (running): its VM is dead']);
});

test('#readBrokenInvariants reports a VM attached to the namespace of another lease', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');
  await harness.imps.createImp({ name: 'dev' });

  const [imp] = await listImps(harness.db);

  invariant(typeof imp?.vmId === 'string');

  harness.fake.attachments.set(imp.vmId, { netns: 'imp-other-9', tap: 'tap9' });

  const broken = await readBrokenInvariants(harness, true);

  expect(broken).toStrictEqual([
    'dev (running): its VM is not attached to the tap and namespace of its lease',
  ]);
});

test('#readBrokenInvariants reports a running imp whose VM was never attached to anything', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');
  await harness.imps.createImp({ name: 'dev' });

  const [imp] = await listImps(harness.db);

  invariant(typeof imp?.vmId === 'string');

  harness.fake.attachments.delete(imp.vmId);

  const broken = await readBrokenInvariants(harness, true);

  expect(broken).toStrictEqual([
    'dev (running): its VM was never attached to a tap or a namespace',
  ]);
});

test('#readBrokenInvariants reports a VM attached to the tap of another imp', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');

  const first = await harness.imps.createImp({ name: 'first' });
  const second = await harness.imps.createImp({ name: 'second' });
  const imps = await listImps(harness.db);

  const firstImp = imps.find((imp) => imp.id === first.id);

  invariant(typeof firstImp?.vmId === 'string');

  harness.fake.attachments.set(firstImp.vmId, { netns: null, tap: `imp${String(second.slot)}` });

  const broken = await readBrokenInvariants(harness, true);

  expect(broken).toStrictEqual([
    'first (running): its VM is not attached to the tap and namespace of its lease',
    `first (running): its VM is attached to the lease of imp ${second.id}`,
  ]);
});

test('#readBrokenInvariants reports a VM on a host tap whose tap nothing observed', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');
  await harness.imps.createImp({ name: 'dev' });

  const [imp] = await listImps(harness.db);

  invariant(typeof imp?.vmId === 'string');

  harness.fake.attachments.set(imp.vmId, { netns: null, tap: null });

  const broken = await readBrokenInvariants(harness, true);

  expect(broken).toStrictEqual([
    'dev (running): its VM is not attached to the tap and namespace of its lease',
  ]);
});
