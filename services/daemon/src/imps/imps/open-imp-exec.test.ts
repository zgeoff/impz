import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import invariant from 'tiny-invariant';
import { createKernelFaultReader } from '../../core/state/create-kernel-fault-reader';
import { readImpByName } from '../../platform/db/list-imps';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubExecAgent } from '../../test-utils/vm/build-stub-exec-agent';
import { buildStubHostResources } from '../../test-utils/vm/build-stub-host-resources';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import type { VmRuntime } from '../../vm/runtime/vm-runtime';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { createImpContext } from './imp-context';
import { createImpVmOps } from './imp-vm-ops';
import { NO_KERNEL_OOPS } from './kernel-oops-watch';
import { openImpExec } from './open-imp-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);
  const directory = await mkdtemp(join(tmpdir(), 'open-imp-exec-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const server = await startStubAgent(join(directory, 'v.sock'), buildStubExecAgent().readFrame);

  stack.defer(() => {
    server.close();
  });

  const dialed: VmHandle[] = [];

  const runtime: VmRuntime = {
    traits: {
      vmm: 'firecracker',
      hasDiffMemory: true,
      hasHugePages: true,
      hasJail: true,
      isRestoreStrict: false,
    },
    bootVm: () => Promise.reject(new Error('no boot')),
    setupCgroup: () => {},
    removeJail: () => Promise.resolve(),
    wakeVm: () => Promise.reject(new Error('no wake')),
    readHostIdentity: () => {
      throw new Error('no host identity');
    },
    findIncompatibility: () => null,
    sleepVm: () => Promise.reject(new Error('no sleep')),
    stopVm: () => Promise.reject(new Error('no stop')),
    adoptVms: () => Promise.resolve([]),
    readVmPhase: () => Promise.resolve('running' as const),
    probeVm: () => Promise.resolve(true),
    dialAgent: (handle) => {
      dialed.push(handle);

      return dialStubAgent(join(directory, 'v.sock'));
    },
    probeAgent: () => Promise.resolve(true),
    readGuestUptimeMs: () => Promise.resolve(null),
    growDisk: () => Promise.resolve(),
    hotplug: null,
    forks: null,
    templates: null,
  };

  const context = createImpContext({
    disk: harness.impd.disk,
    inners: harness.impd.forImps.inners,
    operations: harness.impd.governed.operations,
    clock: harness.clock,
    config: harness.config,
    db: harness.db,
    guestNetwork: harness.impd.imps.guestNetwork,
    taps: {
      setupTap: () => Promise.resolve(),
      removeTap: () => Promise.resolve(),
      readMac: () => null,
    },
    admission: {
      admit: () => Promise.resolve(),
      release: () => {},
      holdPool: () => false,
      commitPool: () => Promise.resolve(),
      settlePool: () => Promise.resolve(),
    },
    vms: runtime,
    storage: harness.storage,
    artifacts: harness.artifacts,
    identity: harness.readIdentity(),
    storageGate: harness.storageGate,
    cgroups: buildStubCpuCgroups().cgroups,
    host: buildStubHostResources(),
    probeUffdDevice: () => false,
    probeTransparentHugePages: () => true,
    growFilesystem: () => Promise.resolve(false),
    sleep: () => Promise.resolve(),
    sleepTiming: { now: () => 0, sleep: () => Promise.resolve() },
    kernelOops: NO_KERNEL_OOPS,
    readNetBytes: () => null,
    runCommand: () => Promise.resolve({ exitCode: 127, stdout: '', stderr: 'no command here' }),
  });

  const parts = { context, turns: harness.impd.imps, ops: createImpVmOps(context, []) };

  return Object.assign(harness, { dialed, parts });
}

test('it runs an exec through the dial that the runtime gives for the VM of the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  const stream = await openImpExec(ctx.parts, {
    request: { argv: ['fail'], tty: false },
    feature: undefined,
    paths: buildImpPaths(ctx.dataDir, created.id),
    imp,
  });

  invariant(stream);

  const events = await Array.fromAsync(stream.events());

  expect({ dialed: ctx.dialed, exit: events.at(-1) }).toStrictEqual({
    dialed: [{ vmm: 'firecracker', vmId: imp.vmId }],
    exit: { type: 'exit', code: 3, signal: 0 },
  });
});

test('it fails an exec that requires the broker on an imp read before its name moved to another imp as not found, and dials nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const first = await createReadyImp(ctx.client, { name: 'dev' });
  const read = await readImpByName(ctx.db, 'dev');

  invariant(read !== undefined, 'the read found the first imp');

  await ctx.client.imps.remove({ name: 'dev' });

  await createReadyImp(ctx.client, { name: 'dev' });

  const opening = openImpExec(ctx.parts, {
    request: { argv: ['true'], tty: false, require: ['broker'] },
    feature: undefined,
    paths: buildImpPaths(ctx.dataDir, first.id),
    imp: read,
  });

  await expect(opening).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'imp dev not found' });

  expect(ctx.dialed).toStrictEqual([]);
});

test('#startFreshImpVm asks the restart hook before the VM stop fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'shore' });

  const seen: string[] = [];

  const ops = createImpVmOps(ctx.parts.context, [
    {
      name: 'example',
      hooks: {
        beforeStop: (target, notice) => {
          seen.push([target.name, notice.how, notice.to].join(' '));

          return Promise.resolve(new Error('ignored on restart'));
        },
      },
    },
  ]);

  const started = ctx.imps.withImp({ kind: 'name', name: 'shore' }, (imp) =>
    ops.startFreshImpVm(imp, 'restart'),
  );

  await expect(started).rejects.toThrow('no stop');

  expect(seen).toStrictEqual(['shore restart stopped']);
});

test('it holds a VM lost before sleep can record an undo', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'sequoia' });

  const context = {
    ...ctx.parts.context,
    vms: { ...ctx.parts.context.vms, probeVm: () => Promise.resolve(false) },
    faults: createKernelFaultReader({
      readOopsSeenAt: () => ctx.now(),
      readCurrentBootId: () => null,
      readOopsOwners: () => null,
    }),
  };

  const ops = createImpVmOps(context, []);

  const sleeping = ctx.imps.withImpId(created.id, (running) => {
    invariant(running);

    ctx.fake.alive.clear();

    return ops.sleepImpVm(running, 'forced', 'manual', { wait: false });
  });

  await expect(sleeping).rejects.toThrow('no sleep');

  const stopped = await readImpByName(ctx.db, 'sequoia');

  expect(stopped).toMatchObject({ state: 'stopped', vmId: null, hasOopsHold: true });
});
