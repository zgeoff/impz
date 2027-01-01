import { expect, onTestFinished, test } from 'bun:test';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { CLAIM_WAKE_KIND, TEMPLATE_RESTORE_KIND } from '../../core/life/load/wake-params';
import { listImps } from '../../platform/db/list-imps';
import { seedOperation } from '../platform/seed-operation';
import { buildMockWakeParams } from '../vm/build-mock-wake-params';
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

test('#readBrokenInvariants reports a running imp whose lease is still claiming', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { env: { ...readImpEnv(), IMP_GUEST_NETNS: 'true' } });

  await harness.createTestImage('ubuntu');

  const created = await harness.imps.createImp({ name: 'dev' });
  const lease = await harness.imps.guestNetwork.readImpLease(created.id);

  invariant(lease);

  await harness.imps.guestNetwork.releaseSlot(lease);

  await harness.imps.guestNetwork.setupSlot({
    slot: lease.slot,
    impId: created.id,
    link: lease.link,
    state: 'claiming',
  });

  const broken = await readBrokenInvariants(harness, true);

  expect(broken).toStrictEqual(['dev (running): its lease is claiming, not open']);
});

test.each([
  { seeded: 'queued', operationState: 'queued' },
  { seeded: 'undoing', operationState: 'running' },
  { seeded: 'ended', operationState: 'failed' },
] as const)(
  '#readBrokenInvariants reports an open lease whose claim wake is $operationState',
  async (row) => {
    const stack = new AsyncDisposableStack();

    onTestFinished(() => stack.disposeAsync());

    const harness = await startTestImpd(stack);

    await harness.createTestImage('ubuntu');

    const created = await harness.imps.createImp({ name: 'dev' });
    const lease = await harness.imps.guestNetwork.readImpLease(created.id);

    invariant(lease);

    await seedOperation(harness.db, {
      kind: CLAIM_WAKE_KIND,
      params: buildMockWakeParams({
        impId: created.id,
        slot: lease.slot,
        leaseId: lease.leaseId,
        claim: {
          kind: 'reidentify',
          claimId: 'claim-1',
          hostname: 'dev',
          machineId: 'a'.repeat(32),
          isHostKeyReset: false,
        },
      }),
      targetId: created.id,
      state: row.seeded,
      nowMs: harness.now(),
    });

    const broken = await readBrokenInvariants(harness, true);

    expect(broken).toStrictEqual([
      `imp ${created.id}: lease ${lease.leaseId} is open, and the claim wake that wanted it is ${row.operationState}`,
    ]);
  },
);

test.each([
  { seeded: 'queued', operationState: 'queued' },
  { seeded: 'undoing', operationState: 'running' },
  { seeded: 'ended', operationState: 'failed' },
] as const)(
  '#readBrokenInvariants reports an open lease whose template restore is $operationState, with no claim step answered',
  async (row) => {
    const stack = new AsyncDisposableStack();

    onTestFinished(() => stack.disposeAsync());

    const harness = await startTestImpd(stack);

    await harness.createTestImage('ubuntu');

    const created = await harness.imps.createImp({ name: 'dev' });
    const lease = await harness.imps.guestNetwork.readImpLease(created.id);

    invariant(lease);

    await seedOperation(harness.db, {
      kind: TEMPLATE_RESTORE_KIND,
      params: buildMockWakeParams({
        impId: created.id,
        slot: lease.slot,
        leaseId: lease.leaseId,
        claim: { kind: 'template', hostname: 'dev', dns: [], isIdentityReset: false },
        template: { placeholderPath: '/templates/shape-1/placeholder.ext4' },
      }),
      targetId: created.id,
      state: row.seeded,
      nowMs: harness.now(),
    });

    const broken = await readBrokenInvariants(harness, true);

    expect(broken).toStrictEqual([
      `imp ${created.id}: lease ${lease.leaseId} is open, and the template restore that wanted it is ${row.operationState}`,
    ]);
  },
);
