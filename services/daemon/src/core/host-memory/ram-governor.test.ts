import { expect, mock, onTestFinished, test } from 'bun:test';
import { toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import fc from 'fast-check';
import invariant from 'tiny-invariant';
import { buildStubGovernedHostArbitraries } from '../../test-utils/imp-ops/build-stub-governed-host-arbitraries';
import { createStubGovernedHost } from '../../test-utils/imp-ops/create-stub-governed-host';
import type { RoomLeft } from '../../test-utils/imp-ops/create-stub-governed-host';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { buildStubEventWriter } from '../../test-utils/platform/build-stub-event-writer';
import { buildStubGatedCall } from '../../test-utils/platform/build-stub-gated-call';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import type { VmRam } from '../../vm/backends/firecracker/read-vm-memory';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { decideImpChange } from '../state/decide-imp-change';
import type { ObservedImpFact } from '../state/types';
import { ENFORCE_INTERVAL_MS, createRamGovernor } from './ram-governor';
import type { MemoryFit } from './types';

test('it refuses to resume a paused VM whose measured RAM puts the host over budget', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1024,
    ids: ['peer', 'paused'],
    awake: [
      { id: 'peer', rssMib: 400 },
      { id: 'paused', rssMib: 800 },
    ],
  });

  const governor = createRamGovernor(host.deps);

  await expect(
    governor.admit({
      id: 'paused',
      vmId: 'paused',
      name: 'paused',
      reserveMib: 256,
      memoryMib: 1024,
      maySleepImps: false,
      handle: buildFirecrackerHandle('paused'),
    }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

test('it charges an unreadable launched VM at its maximum after the reserve expires', async () => {
  const host = createStubGovernedHost({ budgetMib: 1024, ids: ['starting'], awake: [] });
  const governor = createRamGovernor(host.deps);

  governor.rebuild([]);

  await governor.admit({
    id: 'starting',
    vmId: 'starting',
    name: 'starting',
    reserveMib: 256,
    memoryMib: 1024,
  });

  governor.observeLaunch('starting');
  host.applyChange({ kind: 'tick', durationMs: 26_000 }, governor);

  const usage = await governor.readUsage();

  expect(usage.usedMib).toBe(1024);
});

test('it keeps only a start reservation while absence is proved and uses the maximum when it is unknown', async () => {
  const host = createStubGovernedHost({ budgetMib: 1024, ids: ['starting'], awake: [] });
  const absent = { proved: true };

  const governor = createRamGovernor({
    ...host.deps,
    probeStartGone: (start) =>
      absent.proved && start.id === 'starting' && start.vmId === 'v_starting',
  });

  governor.rebuild([]);

  await governor.admit({
    id: 'starting',
    vmId: 'v_starting',
    name: 'starting',
    reserveMib: 256,
    memoryMib: 1024,
  });

  governor.observeLaunch('v_starting');

  const before = await governor.readUsage();

  absent.proved = false;

  const unknown = await governor.readUsage();

  expect({
    before: [before.usedMib, before.reservedMib],
    unknown: [unknown.usedMib, unknown.reservedMib],
  }).toStrictEqual({ before: [0, 256], unknown: [1024, 0] });
});

test('it counts a waking VM once when another VM read crosses the wake reservation expiry', async () => {
  const host = createStubGovernedHost({
    budgetMib: 2048,
    ids: ['peer', 'waking'],
    awake: [{ id: 'peer', rssMib: 250 }],
  });

  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const wake: { reading: VmRam | null } = { reading: null };
  const peer = { pause: false };

  const governor = createRamGovernor({
    ...host.deps,
    probeStartGone: (start) => start.vmId === 'v_waking' && wake.reading === null,
    host: {
      ...host.deps.host,
      readResidentRam: (handle) =>
        handle.vmId === 'v_waking'
          ? Promise.resolve(wake.reading)
          : host.deps.host.readResidentRam(handle),
      readVmRam: async (handle) => {
        if (handle.vmId === 'v_waking') {
          return wake.reading;
        }

        if (peer.pause) {
          paused.resolve();

          await resume.promise;
        }

        return host.deps.host.readVmRam(handle);
      },
    },
  });

  governor.rebuild([]);

  await governor.admit({
    id: 'waking',
    vmId: 'v_waking',
    name: 'waking',
    reserveMib: 700,
    memoryMib: 1024,
  });

  governor.observeLaunch('v_waking');

  peer.pause = true;

  const reading = governor.readUsage();

  await paused.promise;

  host.applyChange({ kind: 'tick', durationMs: 26_000 }, governor);

  wake.reading = { ramMib: 800, hugetlbMib: 0 };

  resume.resolve();

  const usage = await reading;
  const next = await governor.readUsage();

  expect({ usage, next }).toStrictEqual({
    usage: { usedMib: 1050, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 },
    next: { usedMib: 1050, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 },
  });
});

test('it refuses admission using the maximum of a wake missed on the second RAM sample', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1800,
    ids: ['peer'],
    awake: [{ id: 'peer', rssMib: 250 }],
  });

  const starts = [
    { name: 'first', vmId: 'v_first', ramMib: 500 },
    { name: 'second', vmId: 'v_second', ramMib: 750 },
    { name: 'third', vmId: 'v_third', ramMib: 700 },
  ];

  const ram = new Map<string, VmRam>();

  const sample = { isCrossing: false, reads: 0 };

  const governor = createRamGovernor({
    ...host.deps,
    probeStartGone: (start) => !ram.has(start.vmId),
    host: {
      ...host.deps.host,
      readResidentRam: (handle) => {
        if (sample.isCrossing && handle.vmId === 'peer') {
          const start = starts[sample.reads];

          sample.reads += 1;

          if (start !== undefined) {
            host.applyChange({ kind: 'tick', durationMs: 200 }, governor);
            ram.set(start.vmId, { ramMib: start.ramMib, hugetlbMib: 0 });
          }
        }

        return Promise.resolve(ram.get(handle.vmId) ?? host.deps.host.readResidentRam(handle));
      },
      readVmRam: (handle) =>
        Promise.resolve(ram.get(handle.vmId) ?? host.deps.host.readVmRam(handle)),
    },
  });

  governor.rebuild([]);

  for (const start of starts) {
    await governor.admit({ ...start, id: start.name, reserveMib: 100, memoryMib: 800 });

    governor.observeLaunch(start.vmId);
    host.applyChange({ kind: 'tick', durationMs: 200 }, governor);
  }

  host.applyChange({ kind: 'tick', durationMs: 24_300 }, governor);

  sample.isCrossing = true;

  const result = await toSettledResult(
    governor.admit({
      id: 'next',
      vmId: 'v_next',
      name: 'next',
      reserveMib: 300,
      memoryMib: 300,
      maySleepImps: false,
    }),
  );

  expect({ result, reads: sample.reads, admitted: governor.isAdmitted('next') }).toStrictEqual({
    result: {
      status: 'rejected',
      reason: expect.objectContaining({ code: 'RAM_BUDGET_EXCEEDED' }),
    },
    reads: 2,
    admitted: false,
  });
});

test('it refreshes a recovered VM while its parked sibling keeps a maximum charge', async () => {
  const host = createStubGovernedHost({
    budgetMib: 2000,
    ids: ['elm', 'active'],
    awake: [{ id: 'active', rssMib: 380 }],
  });

  const governor = createRamGovernor(host.deps);
  const imp = buildMockImpRecord({ id: 'elm', state: 'running', vmId: 'active' });
  const parked = { vmID: 'parked', imp, pages: 'host', ramMib: 480, isSurvivor: true } as const;

  governor.rebuild([
    { vmID: 'active', imp, pages: 'host', ramMib: 1024, isSurvivor: true },
    parked,
  ]);

  governor.reconcileInventory([{ vmID: 'active', imp, pages: 'host', ramMib: 380 }, parked]);

  const usage = await governor.readUsage();

  expect(usage.usedMib).toBe(860);
});

test('it holds memory for a legacy template missing from the second census until exit is proved', async () => {
  const host = createStubGovernedHost({
    budgetMib: 512,
    ids: ['elm'],
    awake: [{ id: 'elm', rssMib: 400 }],
  });

  const exit = { proved: false };

  const governor = createRamGovernor({
    ...host.deps,
    probeTemplateGone: () => exit.proved,
  });

  governor.rebuild([
    {
      vmID: 'v_old_build',
      imp: null,
      pages: 'unknown',
      ramMib: 300,
      heldMib: 0,
      isSurvivor: true,
      legacyTemplateSocket: '/templates/.build-old/run/api.sock',
    },
  ]);

  governor.reconcileInventory([]);

  const grew = await governor.admitGrow({ vmId: 'elm', id: 'elm', name: 'elm', mib: 64 });

  await governor.enforce();

  const held = await governor.readUsage();

  exit.proved = true;

  const after = await governor.readUsage();

  expect({
    grew,
    heldMib: held.usedMib,
    afterMib: after.usedMib,
    reservedMib: after.reservedMib,
  }).toStrictEqual({ grew: false, heldMib: 700, afterMib: 400, reservedMib: 0 });
});

test('it charges the full region after inventory can no longer verify a VM cap', async () => {
  const host = createStubGovernedHost({
    budgetMib: 2048,
    ids: ['active'],
    awake: [{ id: 'active', rssMib: 400, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 1024, freeMib: 768 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor(host.deps);
  const imp = buildMockImpRecord({ id: 'active', state: 'running', vmId: 'active' });
  const found = { vmID: 'active', imp, pages: 'huge', ramMib: 400, wholeMib: 1024 } as const;

  const request = {
    id: 'next',
    name: 'next',
    vmId: 'next',
    memoryMib: 256,
    reserveMib: 256,
    hugePagesMib: 256,
  };

  governor.rebuild([{ ...found, cappedMib: 256 }]);

  await governor.admit(request);

  governor.endStart(request.vmId);
  governor.reconcileInventory([{ ...found, cappedMib: null }]);

  await expect(governor.admit(request)).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  expect(host.poolCaps.get(found.vmID)).toBe(256);
});

test('it refuses an uncappable pool start before sleeping a victim', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1100,
    ids: ['victim', 'starting'],
    awake: [{ id: 'victim', rssMib: 700 }],
    hugePool: { totalMib: 768, freeMib: 768 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      poolCap: { setMib: () => false, probeCapped: () => Promise.resolve(false) },
    },
  });

  const outcome = await toSettledResult(
    governor.admit({
      id: 'starting',
      vmId: 'starting',
      name: 'starting',
      reserveMib: 512,
      memoryMib: 1024,
      hugePagesMib: 1024,
      elasticPoolMib: 512,
    }),
  );

  expect({ status: outcome.status, sleeps: host.sleepCalls }).toStrictEqual({
    status: 'rejected',
    sleeps: [],
  });
});

test('it ends only the named VM after a committed stop and ignores a repeated exit', async () => {
  const host = createStubGovernedHost({ budgetMib: 1200, ids: [], awake: [] });
  const governor = createRamGovernor(host.deps);
  const imp = buildMockImpRecord({ id: 'elm', state: 'running', vmId: 'old' });

  governor.rebuild([
    { vmID: 'old', imp, pages: 'host', ramMib: 512 },
    { vmID: 'replacement', imp, pages: 'host', ramMib: 300 },
  ]);

  governor.follow(imp, { ...imp, state: 'running', vmId: 'replacement' });

  const replaced = await governor.readUsage();

  governor.follow(imp, { ...imp, state: 'stopped', vmId: null });
  governor.release('old');

  const stopped = await governor.readUsage();

  expect([replaced.usedMib, stopped.usedMib]).toStrictEqual([812, 300]);
});

test('it drops a never-launched grant and its pool cap while preserving the launched sibling charge', async () => {
  const host = createStubGovernedHost({
    budgetMib: 2000,
    ids: [],
    awake: [],
    hugePool: { totalMib: 768, freeMib: 768 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor(host.deps);

  const request = {
    id: 'elm',
    name: 'elm',
    memoryMib: 512,
    reserveMib: 200,
    hugePagesMib: 512,
    elasticPoolMib: 256,
  };

  await governor.admit({ ...request, vmId: 'launched' });

  governor.observeLaunch('launched');

  await governor.admit({ ...request, vmId: 'unlaunched' });

  const ended = ['unlaunched', 'launched'].map((vmID) => governor.endStart(vmID));

  const usage = await governor.readUsage();

  expect({
    ended,
    usedMib: usage.usedMib,
    reservedMib: usage.reservedMib,
  }).toStrictEqual({
    ended: [true, false],
    usedMib: 512,
    reservedMib: 0,
  });

  await expect(
    governor.admit({ ...request, id: 'peer', vmId: 'peer', elasticPoolMib: 512 }),
  ).resolves.toBeUndefined();
});

test('it unwinds a provisional pool cap when the RAM input fails after cap installation', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1600,
    ids: ['peer'],
    awake: [{ id: 'peer', rssMib: 100 }],
    hugePool: { totalMib: 512, freeMib: 512 },
    isPoolCapped: true,
  });

  const cap = host.deps.host.poolCap;
  const writes: (number | null)[] = [];
  let isReadingBroken = true;

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      poolCap: {
        probeCapped: () => Promise.resolve(false),
        setMib: (...args) => {
          writes.push(args[1]);

          return cap?.setMib(...args) ?? false;
        },
      },
      readResidentRam: (handle) =>
        isReadingBroken
          ? Promise.reject(new Error('RAM reading failed'))
          : host.deps.host.readResidentRam(handle),
    },
  });

  const request = {
    id: 'elm',
    name: 'elm',
    vmId: 'v_elm',
    memoryMib: 768,
    reserveMib: 256,
    hugePagesMib: 768,
    elasticPoolMib: 512,
  };

  await expect(governor.admit(request)).rejects.toThrow('RAM reading failed');

  isReadingBroken = false;

  await expect(governor.admit({ ...request, id: 'oak', vmId: 'v_oak' })).resolves.toBeUndefined();

  expect(writes).toStrictEqual([512, null, 512]);
});

test('it charges two outstanding starts for one imp separately', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: [], awake: [] });
  const governor = createRamGovernor(host.deps);
  const ask = { id: 'elm', name: 'elm', memoryMib: 512, reserveMib: 250 };

  await governor.admit({ ...ask, vmId: 'old' });
  await governor.admit({ ...ask, vmId: 'replacement' });

  const both = await governor.readUsage();

  governor.release('old');

  const onlyReplacement = await governor.readUsage();

  expect([both.reservedMib, onlyReplacement.reservedMib]).toStrictEqual([500, 250]);
});

test('#hasGrant holds from the admission of a VM through its launch and its running row, until it exits', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['web'], awake: [] });
  const governor = createRamGovernor(host.deps);
  const imp = buildMockImpRecord({ id: 'web', vmId: null, state: 'sleeping' });
  const running = { ...imp, vmId: 'v_web', state: 'running' as const };
  const read = () => governor.hasGrant('v_web');
  const before = read();

  await governor.admit({
    id: 'web',
    vmId: 'v_web',
    name: 'web',
    reserveMib: 300,
    memoryMib: 512,
  });

  const admitted = read();

  governor.observeLaunch('v_web');
  governor.follow(imp, running);

  const started = read();

  governor.follow(running, imp);

  expect([before, admitted, started, read()]).toStrictEqual([false, true, true, false]);
});

test.each<{
  readonly name: string;
  readonly state: 'running' | 'error';
  readonly fact: Parameters<typeof decideImpChange>[1] | ObservedImpFact;
  readonly charged: readonly string[];
}>([
  {
    name: 'a sleep',
    state: 'running',
    fact: { kind: 'sleeping', vmID: 'v_web', sleptAt: new Date(0), detail: {} },
    charged: [],
  },
  { name: 'a stop', state: 'running', fact: { kind: 'stopped' }, charged: [] },
  {
    name: 'a VM that was lost',
    state: 'running',
    fact: { kind: 'lost', sleptAt: null, awakeUntil: new Date(0), oom: false, fault: null },
    charged: [],
  },
  {
    name: 'a VM that was lost after its memory was written',
    state: 'running',
    fact: { kind: 'lost', sleptAt: new Date(0), awakeUntil: new Date(0), oom: false, fault: null },
    charged: [],
  },
  {
    name: 'a failure that left no VM',
    state: 'running',
    fact: { kind: 'failed', survivor: null, error: 'gone' },
    charged: [],
  },
  {
    name: 'the exit of a survivor',
    state: 'error',
    fact: { kind: 'survivor-exited', vmID: 'v_web' },
    charged: [],
  },
  {
    name: 'a failure whose VM will not die',
    state: 'running',
    fact: { kind: 'failed', survivor: 'v_web', error: 'survived' },
    charged: ['v_web'],
  },
  {
    name: 'a failure that says nothing of the VM',
    state: 'running',
    fact: { kind: 'failed', error: 'broken' },
    charged: ['v_web'],
  },
  {
    name: 'an adoption',
    state: 'running',
    fact: { kind: 'adopted', vmID: 'v_web' },
    charged: ['v_web'],
  },
  {
    name: 'an adoption of another VM',
    state: 'running',
    fact: { kind: 'adopted', vmID: 'v_next' },
    charged: ['v_web', 'v_next'],
  },
  {
    name: 'a disk that grew',
    state: 'running',
    fact: { kind: 'disk-grown', diskBytes: 2 * 1024 ** 3 },
    charged: ['v_web'],
  },
])('it ends a charge for each fact that ends a VM, and for no other: $name', (row) => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: [], awake: [] });
  const governor = createRamGovernor(host.deps);

  const imp = buildMockImpRecord({
    id: 'web',
    state: row.state,
    vmId: 'v_web',
    diskBytes: 1024 ** 3,
  });

  governor.rebuild([{ vmID: 'v_web', imp, ramMib: 300, pages: 'host' }]);

  const fact = { ...row.fact, expected: imp };
  const change = decideImpChange(imp, fact);

  invariant(change);

  const vmId = change.vmId === undefined ? imp.vmId : change.vmId;

  governor.follow(imp, { ...imp, state: change.state, vmId });

  expect(governor.listChargedVMs('web')).toStrictEqual([...row.charged]);
});

test('it keeps the charge of a VM when the row of its imp is removed', () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: [], awake: [] });
  const governor = createRamGovernor(host.deps);
  const imp = buildMockImpRecord({ id: 'web', state: 'running', vmId: 'v_web' });

  governor.rebuild([{ vmID: 'v_web', imp, ramMib: 300, pages: 'host' }]);
  governor.follow(imp, null);

  expect(governor.listChargedVMs('web')).toStrictEqual(['v_web']);
});

test('#endStart keeps the charge of a launched VM until its exit is proved', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: [], awake: [] });

  const gone = new Set<string>();

  const governor = createRamGovernor({
    ...host.deps,
    probeStartGone: (start) => gone.has(start.vmId),
  });

  await governor.admit({
    id: 'web',
    vmId: 'v_web',
    name: 'web',
    reserveMib: 300,
    memoryMib: 512,
  });

  governor.observeLaunch('v_web');

  const running = [governor.endStart('v_web'), governor.hasGrant('v_web')];

  gone.add('v_web');

  const exited = [governor.endStart('v_web'), governor.hasGrant('v_web')];

  expect({ running, exited }).toStrictEqual({ running: [false, true], exited: [true, false] });
});

test('#endStart keeps the charge of a VM that ran before its start asked for memory', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: [], awake: [] });
  const governor = createRamGovernor({ ...host.deps, probeStartGone: () => false });

  await governor.admit({
    id: 'web',
    vmId: 'v_web',
    handle: buildFirecrackerHandle('v_web'),
    name: 'web',
    reserveMib: 300,
    memoryMib: 512,
  });

  expect([governor.endStart('v_web'), governor.hasGrant('v_web')]).toStrictEqual([false, true]);
});

test('#observeLaunch refuses a VM that startup found and nothing has admitted since', () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['web'], awake: [] });
  const governor = createRamGovernor(host.deps);
  const imp = buildMockImpRecord({ id: 'web', vmId: null, state: 'sleeping' });

  governor.rebuild([{ vmID: 'v_web', imp, ramMib: 300, pages: 'host' }]);

  expect(governor.listChargedVMs('web')).toStrictEqual(['v_web']);

  expect(() => {
    governor.observeLaunch('v_web');
  }).toThrow('VM v_web has no memory grant to launch on');
});

test('it reads no host memory for a request cancelled while its victim falls asleep', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['first', 'second', 'starting'],
    awake: [
      { id: 'first', rssMib: 400 },
      { id: 'second', rssMib: 400 },
    ],
  });

  const cancel = new AbortController();

  const reads: string[] = [];

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      readVmRam: (handle) => {
        reads.push(handle.vmId);

        return host.deps.host.readVmRam(handle);
      },
    },
    trySleep: async (id, reason) => {
      const outcome = await host.deps.trySleep(id, reason);

      cancel.abort(new Error('cancelled'));

      reads.length = 0;

      return outcome;
    },
  });

  await expect(
    governor.admit({
      id: 'starting',
      vmId: 'v_starting',
      name: 'starting',
      reserveMib: 700,
      memoryMib: 700,
      signal: cancel.signal,
    }),
  ).rejects.toThrow('cancelled');

  expect(reads).toStrictEqual([]);
});

test('it lets an in-progress sleep finish after cancellation and starts no further victim', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['first', 'second', 'starting'],
    awake: [
      { id: 'first', rssMib: 400 },
      { id: 'second', rssMib: 400 },
    ],
  });

  const started = Promise.withResolvers<void>();
  const sleeping = Promise.withResolvers<void>();

  const cancel = new AbortController();

  onTestFinished(() => {
    sleeping.resolve();
  });

  const governor = createRamGovernor({
    ...host.deps,
    trySleep: async (id, reason) => {
      started.resolve();

      await sleeping.promise;

      return host.deps.trySleep(id, reason);
    },
  });

  const admitted = toSettledResult(
    governor.admit({
      id: 'starting',
      vmId: 'v_starting',
      name: 'starting',
      reserveMib: 700,
      memoryMib: 700,
      signal: cancel.signal,
    }),
  );

  await started.promise;

  cancel.abort(new Error('cancelled'));
  sleeping.resolve();

  const outcome = await admitted;
  const usage = await governor.readUsage();

  expect({
    outcome: outcome.status,
    slept: host.sleepCalls.map((call) => call.id),
    reserved: usage.reservedMib,
  }).toStrictEqual({
    outcome: 'rejected',
    slept: ['first'],
    reserved: 0,
  });
});

test.each([400, 700])(
  'it refuses a %s MiB grant when a victim finishes at the elapsed cutoff',
  async (reserveMib) => {
    const host = createStubGovernedHost({
      budgetMib: 1000,
      ids: ['first', 'second'],
      awake: [
        { id: 'first', rssMib: 400 },
        { id: 'second', rssMib: 400 },
      ],
    });

    const governor = createRamGovernor({
      ...host.deps,
      trySleep: async (id, reason) => {
        const result = await host.deps.trySleep(id, reason);

        host.applyChange({ kind: 'tick', durationMs: 60_000 }, governor);

        return result;
      },
    });

    const outcome = await toSettledResult(
      governor.admit({
        id: 'next',
        vmId: 'next',
        name: 'next',
        memoryMib: reserveMib,
        reserveMib,
      }),
    );

    const usage = await governor.readUsage();

    expect({
      status: outcome.status,
      victims: host.sleepCalls.map((call) => call.id),
      reservedMib: usage.reservedMib,
    }).toStrictEqual({
      status: 'rejected',
      victims: ['first'],
      reservedMib: 0,
    });
  },
);

test('it gives up after 60 s of hooks that do not answer', async () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: names,
    awake: names.map((id) => ({ id, rssMib: 100 })),
  });

  const events = buildStubEventWriter();
  const asked: string[] = [];

  // each victim's hooks stay silent for their 10 s, and then impd passes the victim over
  const governor = createRamGovernor({
    ...host.deps,
    events,
    trySleep: (id) => {
      asked.push(id);
      host.applyChange({ kind: 'tick', durationMs: 10_000 }, governor);

      return Promise.resolve({ kind: 'refused', code: 'BUSY', message: 'a hook gave no answer' });
    },
  });

  const outcome = await toSettledResult(
    governor.admit({
      id: 'next',
      vmId: 'next',
      name: 'next',
      memoryMib: 400,
      reserveMib: 400,
    }),
  );

  expect({ outcome, asked, events: events.written }).toMatchObject({
    outcome: {
      status: 'rejected',
      reason: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'the host is still making room for next; try again',
      },
    },
    asked: ['a', 'b', 'c', 'd', 'e', 'f'],
    events: [{ decision: 'refused', impId: 'next', usedMib: 800, neededMib: 200 }],
  });
});

test('it transfers a startup charge from a temporary ID once and preserves it on repeated reports', async () => {
  const host = createStubGovernedHost({ budgetMib: 1024, ids: [], awake: [] });
  const governor = createRamGovernor(host.deps);

  governor.rebuild([{ vmID: 'process:80:55', imp: null, pages: 'host', ramMib: 512 }]);
  governor.observeAdoption('process:80:55', 'adopted');
  governor.observeAdoption('process:80:55', 'adopted');
  governor.release('process:80:55');

  const usage = await governor.readUsage();

  expect(usage.usedMib).toBe(512);
});

test('it enforces the budget every 5 s, as the docs say', () => {
  expect(ENFORCE_INTERVAL_MS).toBe(5000);
});

test('it admits on the resident counts and walks no VM pages while the budget is far', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b', 'x'],
    awake: [
      { id: 'a', rssMib: 200 },
      { id: 'b', rssMib: 200 },
    ],
  });

  const readVmRam = mock(host.deps.host.readVmRam);
  const governor = createRamGovernor({ ...host.deps, host: { ...host.deps.host, readVmRam } });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 300, memoryMib: 600 });

  expect(readVmRam).not.toHaveBeenCalled();
});

test('it admits a guest on 2 MiB pages whose memory fits the free pool beside what awake guests may still take', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 2048, freeMib: 1792 },
  });

  const governor = createRamGovernor({ ...host.deps });

  const admitted = governor.admit({
    vmId: 'x',
    id: 'x',
    name: 'x',
    reserveMib: 512,
    memoryMib: 1024,
    hugePagesMib: 1024,
  });

  await expect(admitted).resolves.toBeUndefined();
});

test('it refuses a guest on 2 MiB pages that the pool cannot hold, and sleeps no imp for it', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 2048, freeMib: 1792 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 512,
      memoryMib: 1026,
      hugePagesMib: 1026,
    }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message:
      "not enough 2 MiB pages: 1024 of the host's 2048 MiB pool in use or promised to awake imps, 1026 MiB requested",
  });

  expect(host.sleepCalls).toBeEmpty();
});

test("it publishes a refusal of a guest on 2 MiB pages that the pool cannot hold, with the imp's ID", async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 2048, freeMib: 1792 },
  });

  const events = buildStubEventWriter();
  const governor = createRamGovernor({ ...host.deps, events, now: () => 1_000_000 });

  await governor
    .admit({
      vmId: 'x',
      id: 'x',
      name: 'pool-guest',
      reserveMib: 512,
      memoryMib: 1026,
      hugePagesMib: 1026,
    })
    .catch(() => {});

  expect(events.written).toStrictEqual([
    {
      at: 1_000_000,
      ev: 'GovernorDecision',
      budgetMib: 4000,
      decision: 'refused',
      impId: 'x',
      name: 'pool-guest',
      trigger: 'huge page pool',
      usedMib: 1024,
      reserveMib: 1026,
      neededMib: 2,
      protectedCount: 0,
    },
  ]);
});

test('it admits a guest on 2 MiB pages that fits the pool once an awake guest that faulted while its count was read settles', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256, faultMibOnRead: 512 }],
    hugePool: { totalMib: 2048, freeMib: 1792 },
  });

  const waits: number[] = [];

  const governor = createRamGovernor({
    ...host.deps,
    wait: (delayMs) => {
      waits.push(delayMs);

      return Promise.resolve();
    },
  });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 512,
      memoryMib: 1024,
      hugePagesMib: 1024,
    }),
  ).resolves.toBeUndefined();

  expect(waits).toStrictEqual([50]);
});

test('it admits a guest when a competing guest stops during the pool retry', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 300, hugePagesMib: 512, faultMibOnRead: 2 }],
    hugePool: { totalMib: 1024, freeMib: 1024 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    wait: () => {
      host.applyChange({ kind: 'stop', id: 'a' }, governor);

      return Promise.resolve();
    },
  });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 512,
      memoryMib: 768,
      hugePagesMib: 768,
    }),
  ).resolves.toBeUndefined();
});

test('it keeps the pages a priority guest releases during a grow retry', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['vip', 'x'],
    awake: [
      { id: 'vip', rssMib: 300, hugePagesMib: 512, faultMibOnRead: 2 },
      { id: 'x', rssMib: 300, hugePagesMib: 768 },
    ],
    hugePool: { totalMib: 1024, freeMib: 1024 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 512, patterns: ['vip'] },
    wait: () => {
      host.applyChange({ kind: 'stop', id: 'vip' }, governor);

      return Promise.resolve();
    },
  });

  await expect(governor.admitGrow({ vmId: 'x', id: 'x', name: 'x', mib: 64 })).resolves.toBeFalse();
});

test('it refuses a request larger than the pool without waiting for moving pages', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 300, hugePagesMib: 512, faultMibOnEveryRead: 2 }],
    hugePool: { totalMib: 1024, freeMib: 1024 },
  });

  const wait = mock(host.deps.wait);
  const governor = createRamGovernor({ ...host.deps, wait });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 512,
      memoryMib: 1026,
      hugePagesMib: 1026,
    }),
  ).rejects.toMatchObject({ budget: 'pool' });

  expect(wait).not.toHaveBeenCalled();
});

test('it refuses a guest on 2 MiB pages after about a second of reads in which an awake guest faulted each time its count was read', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256, faultMibOnEveryRead: 2 }],
    hugePool: { totalMib: 2048, freeMib: 1792 },
  });

  const waits: number[] = [];

  const governor = createRamGovernor({
    ...host.deps,
    wait: (delayMs) => {
      waits.push(delayMs);

      return Promise.resolve();
    },
  });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 512,
      memoryMib: 1024,
      hugePagesMib: 1024,
    }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  expect(waits).toStrictEqual(Array.from({ length: 19 }, () => 50));
});

test('it refuses a guest on 2 MiB pages that the pool cannot hold at once, with no wait, when no count moved', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 2048, freeMib: 1792 },
  });

  const waits: number[] = [];

  const governor = createRamGovernor({
    ...host.deps,
    wait: (delayMs) => {
      waits.push(delayMs);

      return Promise.resolve();
    },
  });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 512,
      memoryMib: 1026,
      hugePagesMib: 1026,
    }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  expect(waits).toBeEmpty();
});

test('it counts a guest on 2 MiB pages it admitted against the next one until that guest is awake', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['x', 'y'],
    awake: [],
    hugePool: { totalMib: 2048, freeMib: 2048 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({
    vmId: 'x',
    id: 'x',
    name: 'x',
    reserveMib: 512,
    memoryMib: 1536,
    hugePagesMib: 1536,
  });

  const second = governor.admit({
    vmId: 'y',
    id: 'y',
    name: 'y',
    reserveMib: 512,
    memoryMib: 1024,
    hugePagesMib: 1024,
  });

  await expect(second).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

test("it gives a refused boot's pool pages back once its admission is released", async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['x', 'y'],
    awake: [],
    hugePool: { totalMib: 2048, freeMib: 2048 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({
    vmId: 'x',
    id: 'x',
    name: 'x',
    reserveMib: 512,
    memoryMib: 1536,
    hugePagesMib: 1536,
  });

  governor.release('x');

  const second = governor.admit({
    vmId: 'y',
    id: 'y',
    name: 'y',
    reserveMib: 512,
    memoryMib: 1024,
    hugePagesMib: 1024,
  });

  await expect(second).resolves.toBeUndefined();
});

test('it refuses a guest on 2 MiB pages on a host with no pool', async () => {
  const host = createStubGovernedHost({ budgetMib: 4000, ids: ['x'], awake: [] });
  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 64,
      memoryMib: 128,
      hugePagesMib: 128,
    }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

test("it admits a guest on the host's pages on a host with no pool", async () => {
  const host = createStubGovernedHost({ budgetMib: 4000, ids: ['x'], awake: [] });
  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 64, memoryMib: 128 }),
  ).resolves.toBeUndefined();
});

test('it admits a guest on 4 KiB pages against the whole budget on a host whose pool has no pages', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 3000 }],
    hugePool: { totalMib: 0, freeMib: 0 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 900,
      memoryMib: 900,
      maySleepImps: false,
    }),
  ).resolves.toBeUndefined();
});

test('it refuses a guest on 4 KiB pages that fits the whole budget but not the RAM outside the pool, and names that budget', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 800 }],
    hugePool: { totalMib: 3000, freeMib: 3000 },
  });

  const events = buildStubEventWriter();
  const governor = createRamGovernor({ ...host.deps, events });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 300,
      memoryMib: 600,
      maySleepImps: false,
    }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message:
      'not enough RAM outside the huge page pool: 800 of 1000 MiB in use, 300 MiB requested on 4 KiB pages, and no idle imp left to sleep',
    data: { budgetMib: 1000, usedMib: 800, requestedMib: 300, neededMib: 100 },
  });

  expect(events.written.at(-1)).toStrictEqual({
    at: 1_000_000,
    ev: 'GovernorDecision',
    budgetMib: 4000,
    decision: 'refused',
    impId: 'x',
    name: 'x',
    trigger: 'RAM outside the huge page pool',
    usedMib: 800,
    reserveMib: 300,
    neededMib: 100,
    protectedCount: 0,
  });
});

test('it counts an awake elastic guest on transparent huge pages against the RAM outside the pool, and none of the pool', async () => {
  // transparent huge pages are ordinary memory: the guest holds no hugetlb page and asks for no pool
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['elastic', 'x', 'y'],
    awake: [{ id: 'elastic', rssMib: 800, hugePagesMib: 0, hugetlbMib: 0 }],
    hugePool: { totalMib: 3000, freeMib: 3000 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 300,
      memoryMib: 600,
      maySleepImps: false,
    }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: { budgetMib: 1000, usedMib: 800, requestedMib: 300 },
  });

  await expect(
    governor.admit({
      vmId: 'y',
      id: 'y',
      name: 'y',
      reserveMib: 64,
      memoryMib: 3000,
      hugePagesMib: 3000,
    }),
  ).resolves.toBeUndefined();
});

test('it refuses a guest on 4 KiB pages whose memory is larger than the RAM outside the pool', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['x'],
    awake: [],
    hugePool: { totalMib: 3500, freeMib: 3500 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 300, memoryMib: 600 }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message:
      "the imp's memory, at its max (600 MiB), is larger than the RAM budget outside the huge page pool (500 MiB)",
    data: { budgetMib: 500, usedMib: 0, requestedMib: 600, neededMib: 100 },
  });
});

test('it admits a guest on 2 MiB pages that the pool holds while the RAM outside the pool is full', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 1000 }],
    hugePool: { totalMib: 3000, freeMib: 3000 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 512,
      memoryMib: 1024,
      hugePagesMib: 1024,
      maySleepImps: false,
    }),
  ).resolves.toBeUndefined();
});

test('it sleeps an idle guest on 4 KiB pages, never an older one on 2 MiB pages, to make room outside the pool', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['huge', 'small', 'x'],
    awake: [
      { id: 'huge', rssMib: 1100, hugePagesMib: 1024, hugetlbMib: 1024 },
      { id: 'small', rssMib: 900 },
    ],
    hugePool: { totalMib: 3000, freeMib: 1976 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 200, memoryMib: 400 });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['small']);
});

test('it counts what an awake guest on 2 MiB pages holds beside its pool pages against the RAM outside the pool', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['huge', 'x'],
    awake: [{ id: 'huge', rssMib: 1100, hugePagesMib: 1024, hugetlbMib: 1024 }],
    hugePool: { totalMib: 3000, freeMib: 1976 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 950, memoryMib: 950 }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: { budgetMib: 1000, usedMib: 76, requestedMib: 950 },
  });
});

test("it takes a guest's pool pages from the reading of its RAM, never from a separate read that a fault can outdate", async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['huge', 'x'],
    awake: [{ id: 'huge', rssMib: 1100, hugePagesMib: 1024, hugetlbMib: 1024 }],
    hugePool: { totalMib: 3000, freeMib: 1976 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      hugePages: {
        readMappedMib: () => Promise.resolve(null),
        readPool: () => host.deps.host.hugePages?.readPool() ?? null,
        readHugetlbMib: () => Promise.resolve(0),
      },
    },
  });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 500,
      memoryMib: 500,
      maySleepImps: false,
    }),
  ).resolves.toBeUndefined();
});

test('it sleeps an idle guest on 4 KiB pages when the RAM outside the pool runs over while the whole budget holds', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 1200 }],
    hugePool: { totalMib: 3000, freeMib: 3000 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.enforce();

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['a']);
});

test('it refuses a grow that the RAM outside the pool cannot hold', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['grower'],
    awake: [{ id: 'grower', rssMib: 900 }],
    hugePool: { totalMib: 3000, freeMib: 3000 },
  });

  const governor = createRamGovernor({ ...host.deps });

  const admitted = await governor.admitGrow({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 200,
  });

  expect(admitted).toBeFalse();
});

test('it counts the reserve it admitted on the resident counts', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'x'],
    awake: [{ id: 'a', rssMib: 200 }],
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 300, memoryMib: 600 });

  const usage = await governor.readUsage();

  expect(usage).toStrictEqual({
    usedMib: 200,
    reservedMib: 300,
    headroomMib: 0,
    priorityKeptMib: 0,
  });
});

test('it walks every VM and makes room when the resident counts leave too little', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['old', 'new', 'x'],
    awake: [
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const readVmRam = mock(host.deps.host.readVmRam);
  const governor = createRamGovernor({ ...host.deps, host: { ...host.deps.host, readVmRam } });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 500, memoryMib: 600 });

  expect(readVmRam).toHaveBeenCalled();
  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old']);
});

test('it counts the KSM headroom beside the resident counts and makes room for it', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['old', 'x'],
    awake: [{ id: 'old', rssMib: 600 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: { ...host.deps.host, readHeadroomMib: () => Promise.resolve(300) },
  });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 200, memoryMib: 600 });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old']);
});

test('it makes room by what a guest holds now when its pages dipped during an earlier walk', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['old', 'x'],
    awake: [{ id: 'old', rssMib: 900 }],
  });

  const governor = createRamGovernor({ ...host.deps });

  host.applyChange({ kind: 'dip', id: 'old', mib: 200 }, governor);

  await governor.enforce();
  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 400, memoryMib: 600 });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old']);
});

test('it sleeps the least recently active imp that is not busy to make room', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['pinned', 'old', 'new'],
    awake: [
      { id: 'pinned', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({ ...host.deps });

  host.applyChange({ kind: 'busy', id: 'pinned', on: true }, governor);

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 300, memoryMib: 600 });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old']);
});

test('it publishes the sleep it made room with and the admission', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['pinned', 'old', 'new'],
    awake: [
      { id: 'pinned', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const events = buildStubEventWriter();
  const governor = createRamGovernor({ ...host.deps, events });

  host.applyChange({ kind: 'busy', id: 'pinned', on: true }, governor);

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 300, memoryMib: 600 });

  expect(events.written).toStrictEqual([
    {
      at: 1_000_000,
      ev: 'GovernorDecision',
      budgetMib: 1000,
      decision: 'slept',
      impId: 'old',
      name: 'old',
      trigger: 'to make room for x',
      usedMib: 900,
    },
    {
      at: 1_000_000,
      ev: 'GovernorDecision',
      budgetMib: 1000,
      decision: 'admitted',
      impId: 'x',
      name: 'x',
      trigger: 'admission',
      usedMib: 600,
      reserveMib: 300,
    },
  ]);
});

test('it refuses an admit that sleeping the other idle imps cannot make room for, and sleeps none', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['pinned', 'old', 'new'],
    awake: [
      { id: 'pinned', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const events = buildStubEventWriter();
  const governor = createRamGovernor({ ...host.deps, events });

  host.applyChange({ kind: 'busy', id: 'pinned', on: true }, governor);

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 300, memoryMib: 600 });

  await expect(
    governor.admit({ vmId: 'y', id: 'y', name: 'y', reserveMib: 900, memoryMib: 900 }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old']);

  expect(events.written.at(-1)).toStrictEqual({
    at: 1_000_000,
    ev: 'GovernorDecision',
    budgetMib: 1000,
    decision: 'refused',
    impId: 'y',
    name: 'y',
    trigger: 'admission',
    usedMib: 900,
    reserveMib: 900,
    neededMib: 800,
    protectedCount: 1,
  });
});

test('it never admits an imp whose memory is larger than the whole budget', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['idle', 'huge'],
    awake: [{ id: 'idle', rssMib: 300 }],
  });

  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({ vmId: 'huge', id: 'huge', name: 'huge', reserveMib: 100, memoryMib: 1001 }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: { budgetMib: 1000, usedMib: 300, requestedMib: 1001 },
  });

  expect(host.sleepCalls).toStrictEqual([]);
});

test('it picks the next victim when the one it picked is skipped', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['old', 'mid', 'new'],
    awake: [
      { id: 'old', rssMib: 300 },
      { id: 'mid', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({ ...host.deps });

  host.refuseSleep('old', 'skipped');

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 300, memoryMib: 300 });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old', 'mid']);
});

test('it refuses an admit once only victims that are skipped are left', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['old', 'mid', 'new'],
    awake: [
      { id: 'old', rssMib: 300 },
      { id: 'mid', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({ ...host.deps });

  host.refuseSleep('old', 'skipped');

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 300, memoryMib: 300 });

  await expect(
    governor.admit({ vmId: 'y', id: 'y', name: 'y', reserveMib: 700, memoryMib: 700 }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

test('it sleeps no more imps for a rejected admit once a victim is skipped', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['old', 'mid', 'new'],
    awake: [
      { id: 'old', rssMib: 300 },
      { id: 'mid', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({ ...host.deps });

  host.refuseSleep('mid', 'skipped');

  await expect(
    governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 900, memoryMib: 900 }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old', 'mid']);
});

test('it refuses an admit with the disk error when a victim had no room for its snapshot', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['old', 'new'],
    awake: [
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    readDiskFullError: () => new Error('the disk has no room for a snapshot'),
  });

  host.refuseSleep('old', 'diskFull');

  await expect(
    governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 900, memoryMib: 900 }),
  ).rejects.toThrowWithMessage(Error, 'the disk has no room for a snapshot');
});

test('it counts the whole reservation of a start until its VM launches', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['x'], awake: [] });
  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 600, memoryMib: 800 });

  host.applyChange({ kind: 'tick', durationMs: 60_000 }, governor);

  await expect(
    governor.admit({ vmId: 'y', id: 'y', name: 'y', reserveMib: 600, memoryMib: 800 }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

test('it counts the reservation again when a VM launches again under the same ID', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['x'], awake: [] });
  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 400, memoryMib: 800 });

  governor.observeLaunch('x');
  host.applyChange({ kind: 'tick', durationMs: 24_000 }, governor);
  governor.observeLaunch('x');
  host.applyChange({ kind: 'tick', durationMs: 24_000 }, governor);

  expect(governor.isAdmitted('x')).toBeTrue();
});

test("it counts a reservation for the agent's 15 s deadline and 10 s more after the launch, and not a moment longer", async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['x'], awake: [] });
  const governor = createRamGovernor({ ...host.deps, probeStartGone: () => true });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 400, memoryMib: 800 });

  governor.observeLaunch('x');
  host.applyChange({ kind: 'tick', durationMs: 25_000 }, governor);

  const atDeadline = await governor.readUsage();

  host.applyChange({ kind: 'tick', durationMs: 1 }, governor);

  const after = await governor.readUsage();

  expect(atDeadline.reservedMib).toBe(400);
  expect(after.reservedMib).toBe(0);
});

test('it reports an imp as admitted while its reservation counts', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['x', 'y'], awake: [] });
  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 400, memoryMib: 800 });

  expect([governor.isAdmitted('x'), governor.isAdmitted('y')]).toStrictEqual([true, false]);
});

test('it reports an imp as not admitted once its reservation is released', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['x'], awake: [] });
  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 400, memoryMib: 800 });

  governor.release('x');

  expect(governor.isAdmitted('x')).toBeFalse();
});

test('it reports an imp as not admitted once its reservation runs out', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['x'], awake: [] });
  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 400, memoryMib: 800 });

  governor.observeLaunch('x');
  host.applyChange({ kind: 'tick', durationMs: 25_001 }, governor);

  expect(governor.isAdmitted('x')).toBeFalse();
});

test('it sleeps every idle imp, oldest first, when together they cannot reach the budget', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['big', 'old', 'mid', 'new'],
    awake: [
      { id: 'big', rssMib: 2000 },
      { id: 'old', rssMib: 100 },
      { id: 'mid', rssMib: 100 },
      { id: 'new', rssMib: 100 },
    ],
  });

  const logs = captureImpdLogs();
  const governor = createRamGovernor({ ...host.deps });

  host.applyChange({ kind: 'hold', id: 'big', on: true }, governor);

  await governor.enforce();

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old', 'mid', 'new']);

  expect(['big', 'old', 'mid', 'new'].filter((id) => host.findImp(id).awake)).toStrictEqual([
    'big',
  ]);

  expect(logs).toStrictEqual(['INFO impd.governor slept 3, RAM still over budget by 1000 MiB']);
});

test('it asks no imp and stays quiet on the passes after nothing is left to sleep', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['big', 'old', 'mid', 'new'],
    awake: [
      { id: 'big', rssMib: 2000 },
      { id: 'old', rssMib: 100 },
      { id: 'mid', rssMib: 100 },
      { id: 'new', rssMib: 100 },
    ],
  });

  const logs = captureImpdLogs();
  const governor = createRamGovernor({ ...host.deps });

  host.applyChange({ kind: 'hold', id: 'big', on: true }, governor);

  await governor.enforce();
  await governor.enforce();
  await governor.enforce();
  await governor.enforce();

  expect(host.sleepCalls).toHaveLength(3);
  expect(logs).toHaveLength(1);
});

test('it still sleeps the other idle imps when one is skipped', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['big', 'old', 'mid', 'new'],
    awake: [
      { id: 'big', rssMib: 2000 },
      { id: 'old', rssMib: 100 },
      { id: 'mid', rssMib: 100 },
      { id: 'new', rssMib: 100 },
    ],
  });

  const governor = createRamGovernor({ ...host.deps });

  host.applyChange({ kind: 'hold', id: 'big', on: true }, governor);
  host.refuseSleep('mid', 'skipped');

  await governor.enforce();

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old', 'mid', 'new']);

  expect(['big', 'old', 'mid', 'new'].filter((id) => host.findImp(id).awake)).toStrictEqual([
    'big',
    'mid',
  ]);
});

test('it sleeps no imp for an admit when the idle imps together cannot make room', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['big', 'old', 'mid', 'new'],
    awake: [
      { id: 'big', rssMib: 2000 },
      { id: 'old', rssMib: 100 },
      { id: 'mid', rssMib: 100 },
      { id: 'new', rssMib: 100 },
    ],
  });

  const governor = createRamGovernor({ ...host.deps });

  host.applyChange({ kind: 'hold', id: 'big', on: true }, governor);

  await expect(
    governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 100, memoryMib: 100 }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  expect(host.sleepCalls).toStrictEqual([]);
});

test('it says once that nothing is left to sleep, until usage is under the budget again', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['big'],
    awake: [{ id: 'big', rssMib: 2000 }],
  });

  const logs = captureImpdLogs();
  const governor = createRamGovernor({ ...host.deps });

  host.applyChange({ kind: 'hold', id: 'big', on: true }, governor);

  await governor.enforce();
  await governor.enforce();

  host.applyChange({ kind: 'rss', id: 'big', mib: 500 }, governor);

  await governor.enforce();

  host.applyChange({ kind: 'rss', id: 'big', mib: 1500 }, governor);

  await governor.enforce();

  expect(logs).toStrictEqual([
    'INFO impd.governor RAM over budget by 1000 MiB and no idle imp left to sleep',
    'INFO impd.governor RAM over budget by 500 MiB and no idle imp left to sleep',
  ]);
});

test('it admits an admission that may not sleep imps into free room, and publishes nothing without a name', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['idle', 't1'],
    awake: [{ id: 'idle', rssMib: 600 }],
  });

  const events = buildStubEventWriter();
  const governor = createRamGovernor({ ...host.deps, events });

  await governor.admit({
    vmId: 't1',
    id: 't1',
    name: null,
    reserveMib: 300,
    memoryMib: 600,
    maySleepImps: false,
  });

  const usage = await governor.readUsage();

  expect(usage.reservedMib).toBe(300);
  expect(events.written).toStrictEqual([]);
});

test('it refuses an admission that may not sleep imps once the free room is gone, and sleeps none', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['idle', 't1', 't2'],
    awake: [{ id: 'idle', rssMib: 600 }],
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({
    vmId: 't1',
    id: 't1',
    name: null,
    reserveMib: 300,
    memoryMib: 600,
    maySleepImps: false,
  });

  await expect(
    governor.admit({
      vmId: 't2',
      id: 't2',
      name: null,
      reserveMib: 300,
      memoryMib: 600,
      maySleepImps: false,
    }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  expect(host.sleepCalls).toStrictEqual([]);
});

test('it reports no headroom while KSM saves nothing', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b'],
    awake: [
      { id: 'a', rssMib: 300 },
      { id: 'b', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: { ...host.deps.host, readHeadroomMib: () => Promise.resolve(0) },
  });

  const usage = await governor.readUsage();

  expect(usage).toStrictEqual({ usedMib: 600, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 });
});

test('it admits a waiting foreground admission before a background admission, a grow and an enforce pass queued ahead of it', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'held', 'built', 'woken'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  const listing = buildStubGatedCall(host.deps.listAwake);
  const governor = createRamGovernor({ ...host.deps, listAwake: listing.call });
  const finished: string[] = [];

  const queued = [
    governor.admit({ vmId: 'held', id: 'held', name: 'held', reserveMib: 50, memoryMib: 100 }),
    governor.admit({
      vmId: 'built',
      id: 'built',
      name: 'built',
      reserveMib: 50,
      memoryMib: 100,
      isBackground: true,
    }),
    governor.admitGrow({ vmId: 'a', id: 'a', name: 'a', mib: 50 }),
    governor.enforce(),
    governor.admit({ vmId: 'woken', id: 'woken', name: 'woken', reserveMib: 50, memoryMib: 100 }),
  ];

  const settled = queued.map(async (work, index) => {
    await work;

    finished.push(['held', 'built', 'grow', 'enforce', 'woken'][index] ?? '');
  });

  listing.open();

  await Promise.all(settled);

  expect(finished).toStrictEqual(['held', 'woken', 'built', 'grow', 'enforce']);
});

test('it measures every awake imp at once, each read started before any ends', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b', 'c'],
    awake: [
      { id: 'a', rssMib: 100 },
      { id: 'b', rssMib: 200 },
      { id: 'c', rssMib: 300 },
    ],
  });

  const pending = new Map<string, PromiseWithResolvers<VmRam | null>>();

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      readVmRam: (handle) => {
        const read = Promise.withResolvers<VmRam | null>();

        pending.set(handle.vmId, read);

        return read.promise;
      },
    },
  });

  const usage = governor.readUsage();

  await waitFor(() => {
    expect([...pending.keys()]).toStrictEqual(['a', 'b', 'c']);
  });

  for (const [id, read] of pending) {
    const ramMib = await host.deps.host.readVmRam({ vmm: 'firecracker', vmId: id });

    read.resolve(ramMib);
  }

  const measured = await usage;

  expect(measured).toStrictEqual({
    usedMib: 600,
    reservedMib: 0,
    headroomMib: 0,
    priorityKeptMib: 0,
  });
});

test('it reports the KSM headroom in the usage', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b'],
    awake: [
      { id: 'a', rssMib: 300 },
      { id: 'b', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: { ...host.deps.host, readHeadroomMib: () => Promise.resolve(300) },
  });

  const usage = await governor.readUsage();

  expect(usage).toStrictEqual({
    usedMib: 600,
    reservedMib: 0,
    headroomMib: 300,
    priorityKeptMib: 0,
  });
});

test('it reports locked host memory as used', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 300 }],
  });

  const governor = createRamGovernor({ ...host.deps, readLockedMib: () => 90 });

  const usage = await governor.readUsage();

  expect(usage).toStrictEqual({ usedMib: 390, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 });
});

test('it counts locked host memory against the budget, so an admission makes room for it', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b', 'c'],
    awake: [
      { id: 'a', rssMib: 300 },
      { id: 'b', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({ ...host.deps, readLockedMib: () => 300 });

  await governor.admit({ vmId: 'c', id: 'c', name: 'c', reserveMib: 200, memoryMib: 512 });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['a']);
});

test('it counts the KSM headroom against the budget, so a merged page that splits still fits', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b', 'c'],
    awake: [
      { id: 'a', rssMib: 300 },
      { id: 'b', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: { ...host.deps.host, readHeadroomMib: () => Promise.resolve(300) },
  });

  await governor.admit({ vmId: 'c', id: 'c', name: 'c', reserveMib: 200, memoryMib: 512 });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['a']);
});

test('it sleeps the least recently active idle imp for a grow, never the grower', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['grower', 'old', 'new'],
    awake: [
      { id: 'grower', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({ ...host.deps });

  const admitted = await governor.admitGrow({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 260,
  });

  expect(admitted).toBeTrue();
  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old']);
});

test('it asks the idle guests other than the grower to give back memory before a grow sleeps one', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['grower', 'old', 'new'],
    awake: [
      { id: 'grower', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const reclaims: (readonly string[])[] = [];

  const governor = createRamGovernor({
    ...host.deps,
    tryUnplug: (ids) => {
      reclaims.push(ids);

      return host.deps.tryUnplug(ids);
    },
  });

  await governor.admitGrow({ vmId: 'grower', id: 'grower', name: 'grower', mib: 260 });

  expect(reclaims).toStrictEqual([['old', 'new']]);
});

test('it counts a grow as reserved until the grower measures it', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['grower', 'old', 'new'],
    awake: [
      { id: 'grower', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admitGrow({ vmId: 'grower', id: 'grower', name: 'grower', mib: 260 });

  const usage = await governor.readUsage();

  expect(usage).toStrictEqual({
    usedMib: 600,
    reservedMib: 260,
    headroomMib: 0,
    priorityKeptMib: 0,
  });
});

test('it sleeps no imp when an unplug the reclaim did not count made room', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['old', 'x'],
    awake: [{ id: 'old', rssMib: 700 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    tryUnplug: () => {
      host.applyChange({ kind: 'rss', id: 'old', mib: 300 }, governor);

      return Promise.resolve(0);
    },
  });

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 500, memoryMib: 600 });

  expect(host.sleepCalls).toStrictEqual([]);
});

test('it puts back the wake reservation that a released grow counted in', async () => {
  const host = createStubGovernedHost({
    budgetMib: 2000,
    ids: ['grower'],
    awake: [{ id: 'grower', rssMib: 300 }],
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    reserveMib: 500,
    memoryMib: 600,
  });

  await governor.admitGrow({ vmId: 'grower', id: 'grower', name: 'grower', mib: 260 });

  governor.releaseGrow('grower');

  const usage = await governor.readUsage();

  expect(usage).toStrictEqual({
    usedMib: 300,
    reservedMib: 200,
    headroomMib: 0,
    priorityKeptMib: 0,
  });
});

test('it reserves nothing once a grow with no reservation before it is released', async () => {
  const host = createStubGovernedHost({
    budgetMib: 2000,
    ids: ['grower'],
    awake: [{ id: 'grower', rssMib: 300 }],
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admitGrow({ vmId: 'grower', id: 'grower', name: 'grower', mib: 260 });

  governor.releaseGrow('grower');

  const usage = await governor.readUsage();

  expect(usage).toStrictEqual({ usedMib: 300, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 });
});

test('it keeps a wake reservation made after a grow when the grow is released', async () => {
  const host = createStubGovernedHost({
    budgetMib: 2000,
    ids: ['grower'],
    awake: [{ id: 'grower', rssMib: 300 }],
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admitGrow({ vmId: 'grower', id: 'grower', name: 'grower', mib: 260 });

  await governor.admit({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    reserveMib: 500,
    memoryMib: 600,
  });

  governor.releaseGrow('grower');

  const usage = await governor.readUsage();

  expect(usage).toStrictEqual({
    usedMib: 300,
    reservedMib: 200,
    headroomMib: 0,
    priorityKeptMib: 0,
  });
});

test('it refuses a grow when only busy imps could make room, and publishes why', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['grower', 'old', 'new'],
    awake: [
      { id: 'grower', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const events = buildStubEventWriter();
  const governor = createRamGovernor({ ...host.deps, events });

  host.applyChange({ kind: 'busy', id: 'old', on: true }, governor);
  host.applyChange({ kind: 'busy', id: 'new', on: true }, governor);

  const admitted = await governor.admitGrow({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 260,
  });

  expect(admitted).toBeFalse();
  expect(host.sleepCalls).toStrictEqual([]);

  expect(events.written).toStrictEqual([
    {
      at: 1_000_000,
      ev: 'GovernorDecision',
      budgetMib: 1000,
      decision: 'refused',
      impId: 'grower',
      name: 'grower',
      trigger: 'grow',
      usedMib: 900,
      reserveMib: 260,
      neededMib: 160,
      protectedCount: 2,
    },
  ]);
});

test('it makes no room and reserves nothing for a grow of an imp that is no longer awake', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['grower', 'old', 'new'],
    awake: [
      { id: 'grower', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const reclaims: (readonly string[])[] = [];

  const governor = createRamGovernor({
    ...host.deps,
    tryUnplug: (ids) => {
      reclaims.push(ids);

      return host.deps.tryUnplug(ids);
    },
  });

  host.applyChange({ kind: 'stop', id: 'grower' }, governor);

  const admitted = await governor.admitGrow({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 260,
  });

  const usage = await governor.readUsage();

  expect(admitted).toBeFalse();
  expect(reclaims).toStrictEqual([]);
  expect(host.sleepCalls).toStrictEqual([]);
  expect(usage).toStrictEqual({ usedMib: 600, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 });
});

test('it counts the KSM headroom for a grow, as for a boot or a wake', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['old', 'grower'],
    awake: [
      { id: 'old', rssMib: 300 },
      { id: 'grower', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      readHeadroomMib: (handles) => {
        const headroomMib = handles.length > 1 ? 300 : 0;

        return Promise.resolve(headroomMib);
      },
    },
  });

  const admitted = await governor.admitGrow({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 200,
  });

  expect(admitted).toBeTrue();
  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['old']);
});

test('it lets idle guests unplug instead of sleeping an imp for a boot', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['grower', 'old', 'new', 'x'],
    awake: [
      { id: 'grower', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const reclaims: (readonly string[])[] = [];

  const governor = createRamGovernor({
    ...host.deps,
    tryUnplug: (ids) => {
      reclaims.push(ids);

      return host.deps.tryUnplug(ids);
    },
  });

  host.applyChange({ kind: 'spare', id: 'new', mib: 200 }, governor);

  const logs = captureImpdLogs();

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 250, memoryMib: 512 });

  expect(reclaims).toStrictEqual([['grower', 'old', 'new']]);
  expect(host.sleepCalls).toStrictEqual([]);

  expect(logs).toContain(
    'INFO impd.governor unplugged 200 MiB from idle imps (to make room for x)',
  );
});

test('it lets idle guests unplug before enforcement sleeps an imp', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['grower', 'old', 'new', 'x'],
    awake: [
      { id: 'grower', rssMib: 300 },
      { id: 'old', rssMib: 300 },
      { id: 'new', rssMib: 300 },
    ],
  });

  const reclaims: (readonly string[])[] = [];

  const governor = createRamGovernor({
    ...host.deps,
    tryUnplug: (ids) => {
      reclaims.push(ids);

      return host.deps.tryUnplug(ids);
    },
  });

  host.applyChange({ kind: 'spare', id: 'new', mib: 200 }, governor);

  await governor.admit({ vmId: 'x', id: 'x', name: 'x', reserveMib: 250, memoryMib: 512 });

  host.applyChange({ kind: 'rss', id: 'old', mib: 900 }, governor);

  await governor.enforce();

  expect(reclaims).toStrictEqual([
    ['grower', 'old', 'new'],
    ['grower', 'old', 'new'],
  ]);

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['grower']);
});

test('it keeps each admission within the budget and never asks a pinned imp to sleep, one op at a time', async () => {
  const arbitraries = buildStubGovernedHostArbitraries(['a', 'b', 'c', 'd', 'e', 'f']);

  const opArb = fc.oneof(
    arbitraries.admit,
    arbitraries.change,
    fc.constant({ kind: 'enforce' as const }),
  );

  await fc.assert(
    fc.asyncProperty(arbitraries.awake, fc.array(opArb, { maxLength: 40 }), async (awake, ops) => {
      const host = createStubGovernedHost({
        budgetMib: 1000,
        ids: ['a', 'b', 'c', 'd', 'e', 'f'],
        awake,
      });

      const governor = createRamGovernor({
        ...host.deps,
        trySleep: async (id, reason) => {
          const finished = await host.deps.trySleep(id, reason);

          if (finished === null) {
            governor.release(id);
          }

          return finished;
        },
      });

      for (const op of ops) {
        const awakeBefore = [...host.imps.values()].filter((imp) => imp.awake).length;
        const callsBefore = host.sleepCalls.length;
        let rejected = false;

        if (op.kind === 'admit') {
          if (host.findImp(op.id).awake) {
            continue;
          }

          const outcome = await governor
            .admit({
              vmId: op.id,
              id: op.id,
              name: op.id,
              reserveMib: op.reserveMib,
              memoryMib: op.reserveMib + op.extraMib,
            })
            .then(() => 'admitted' as const)
            .catch((error: unknown) => {
              expect(error).toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

              return 'rejected' as const;
            });

          if (outcome === 'admitted') {
            host.markAdmitted(op.id);

            const usage = await governor.readUsage();

            expect(usage.usedMib + usage.reservedMib).toBeLessThanOrEqual(1000);
          } else {
            rejected = true;

            const reservedMib = await host.readReservation(op.id, governor);

            expect(reservedMib).toBe(0);
          }
        } else if (op.kind === 'enforce') {
          await governor.enforce();

          expect(host.getRoomLeft()).toSatisfy(
            (room: RoomLeft) => room.overMib <= 0 || room.eligibleAwake === 0,
          );
        } else {
          host.applyChange(op, governor);
        }

        const calls = host.sleepCalls.slice(callsBefore);

        expect(calls.filter((call) => !call.eligible)).toStrictEqual([]);
        expect(calls.length).toBeLessThanOrEqual(awakeBefore);

        if (rejected) {
          expect(calls.slice(-1).map((call) => call.outcome)).not.toContain('slept');
        }
      }
    }),
    { numRuns: 200 },
  );
});

test('it gets a crowded host under the budget or sleeps every imp it may', async () => {
  const crowdedArb = fc.uniqueArray(
    fc.record({
      id: fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f'),
      rssMib: fc.integer({ min: 0, max: 1000 }),
      held: fc.boolean(),
      busy: fc.boolean(),
    }),
    { selector: (imp) => imp.id, minLength: 1, maxLength: 6 },
  );

  await fc.assert(
    fc.asyncProperty(crowdedArb, async (crowded) => {
      const host = createStubGovernedHost({
        budgetMib: 1000,
        ids: ['a', 'b', 'c', 'd', 'e', 'f'],
        awake: crowded,
      });

      const governor = createRamGovernor({ ...host.deps });

      for (const imp of crowded) {
        host.applyChange({ kind: 'hold', id: imp.id, on: imp.held }, governor);
        host.applyChange({ kind: 'busy', id: imp.id, on: imp.busy }, governor);
      }

      await governor.enforce();

      expect(host.sleepCalls.filter((call) => !call.eligible)).toStrictEqual([]);

      expect(host.getRoomLeft()).toSatisfy(
        (room: RoomLeft) => room.overMib <= 0 || room.eligibleAwake === 0,
      );
    }),
    { numRuns: 300 },
  );
});

test('it settles concurrent admits with holds and RSS changes inside them, leaving no reservation for a rejected one', async () => {
  const arbitraries = buildStubGovernedHostArbitraries(['a', 'b', 'c', 'd', 'e', 'f']);

  const admitsArb = fc.uniqueArray(arbitraries.admit, {
    selector: (admit) => admit.id,
    maxLength: 4,
  });

  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      arbitraries.awake,
      admitsArb,
      fc.array(arbitraries.change, { maxLength: 20 }),
      async (scheduler, awake, admits, changes) => {
        const host = createStubGovernedHost({
          budgetMib: 1000,
          ids: ['a', 'b', 'c', 'd', 'e', 'f'],
          awake,
        });

        const governor = createRamGovernor({ ...host.deps });

        host.pacer.pace = () => scheduler.schedule(Promise.resolve());

        const pending = admits.filter((admit) => !host.findImp(admit.id).awake);

        const admitting = pending.map((admit) =>
          governor
            .admit({
              vmId: admit.id,
              id: admit.id,
              name: admit.id,
              reserveMib: admit.reserveMib,
              memoryMib: admit.reserveMib + admit.extraMib,
            })
            .then(() => {
              host.markAdmitted(admit.id);

              return { id: admit.id, outcome: 'admitted' as const };
            })
            .catch((error: unknown) => {
              // the clock ticks while an admit makes room, so it can also run out of its 60 s
              expect(error).toMatchObject({
                code: expect.toBeOneOf(['RAM_BUDGET_EXCEEDED', 'SERVICE_UNAVAILABLE']),
              });

              return { id: admit.id, outcome: 'rejected' as const };
            }),
        );

        const enforcing = governor.enforce();

        const changing = changes.map(async (change) => {
          await scheduler.schedule(Promise.resolve());

          host.applyChange(change, governor);
        });

        const outcomes = await scheduler.waitFor(Promise.all(admitting));

        await scheduler.waitFor(Promise.all([enforcing, ...changing]));

        expect(host.sleepCalls.length).toBeLessThanOrEqual((admitting.length + 1) * 6);

        host.pacer.pace = () => Promise.resolve();

        for (const admitted of outcomes) {
          if (admitted.outcome === 'rejected') {
            const reservedMib = await host.readReservation(admitted.id, governor);

            expect(reservedMib).toBe(0);
          }
        }

        await governor.enforce();

        expect(host.getRoomLeft()).toSatisfy(
          (room: RoomLeft) => room.overMib <= 0 || room.eligibleAwake === 0,
        );
      },
    ),
    { numRuns: 200 },
  );
});

test('it keeps a grow within the budget, never sleeps its grower, and sleeps only for room it then has', async () => {
  const arbitraries = buildStubGovernedHostArbitraries(['a', 'b', 'c', 'd', 'e', 'f']);

  const opArb = fc.oneof(
    fc.record({
      kind: fc.constant('grow' as const),
      id: fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f'),
      mib: fc.integer({ min: 2, max: 600 }),
    }),
    arbitraries.change,
    fc.constant({ kind: 'enforce' as const }),
  );

  await fc.assert(
    fc.asyncProperty(arbitraries.awake, fc.array(opArb, { maxLength: 40 }), async (awake, ops) => {
      const host = createStubGovernedHost({
        budgetMib: 1000,
        ids: ['a', 'b', 'c', 'd', 'e', 'f'],
        awake,
      });

      const governor = createRamGovernor({
        ...host.deps,
        trySleep: async (id, reason) => {
          const finished = await host.deps.trySleep(id, reason);

          if (finished === null) {
            governor.release(id);
          }

          return finished;
        },
      });

      for (const op of ops) {
        if (op.kind === 'enforce') {
          await governor.enforce();

          continue;
        }

        if (op.kind !== 'grow') {
          host.applyChange(op, governor);
          continue;
        }

        if (!host.findImp(op.id).awake) {
          continue;
        }

        const callsBefore = host.sleepCalls.length;

        const admitted = await governor.admitGrow({
          vmId: op.id,
          id: op.id,
          name: op.id,
          mib: op.mib,
        });

        const calls = host.sleepCalls.slice(callsBefore);

        expect(calls.map((call) => call.id)).not.toContain(op.id);
        expect(calls.filter((call) => !call.eligible)).toStrictEqual([]);

        if (admitted) {
          const usage = await governor.readUsage();

          expect(usage.usedMib + usage.reservedMib).toBeLessThanOrEqual(1000);

          host.findImp(op.id).rssMib += op.mib;

          governor.keepGrow(op.id);
        } else {
          expect(calls.slice(-1).map((call) => call.outcome)).not.toContain('slept');
        }
      }
    }),
    { numRuns: 500 },
  );
});

test('it admits a priority imp into the RAM kept for it after an imp outside the patterns asked for that RAM', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['agent-a', 'agent-b', 'chat-a'],
    awake: [{ id: 'agent-a', rssMib: 300 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

  await Promise.allSettled([
    governor.admit({
      vmId: 'agent-b',
      id: 'agent-b',
      name: 'agent-b',
      reserveMib: 400,
      memoryMib: 600,
    }),
  ]);

  await expect(
    governor.admit({
      vmId: 'chat-a',
      id: 'chat-a',
      name: 'chat-a',
      reserveMib: 400,
      memoryMib: 600,
    }),
  ).resolves.toBeUndefined();
});

test('it refuses an imp outside the priority patterns that would take the RAM kept for priority imps, and names that RAM', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['agent-a', 'agent-b'],
    awake: [{ id: 'agent-a', rssMib: 300 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

  await expect(
    governor.admit({
      vmId: 'agent-b',
      id: 'agent-b',
      name: 'agent-b',
      reserveMib: 400,
      memoryMib: 600,
    }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message:
      'not enough RAM: 300 of 1000 MiB in use and 400 MiB kept for priority imps (chat-*), 400 MiB requested, and no idle imp left to sleep',
    data: { neededMib: 100 },
  });
});

test.each([
  { reserveMib: 300, outcome: 'fulfilled' },
  { reserveMib: 301, outcome: 'rejected' },
])(
  'it counts only the kept RAM that awake priority imps leave unused, so $reserveMib MiB is $outcome',
  async (row) => {
    const host = createStubGovernedHost({
      budgetMib: 1000,
      ids: ['chat-a', 'agent-a', 'agent-b'],
      awake: [
        { id: 'chat-a', rssMib: 300 },
        { id: 'agent-a', rssMib: 300 },
      ],
    });

    const governor = createRamGovernor({
      ...host.deps,
      priority: { mib: 400, patterns: ['chat-*'] },
    });

    host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

    const outcomes = await Promise.allSettled([
      governor.admit({
        vmId: 'agent-b',
        id: 'agent-b',
        name: 'agent-b',
        reserveMib: row.reserveMib,
        memoryMib: 600,
      }),
    ]);

    expect(outcomes.map((outcome) => outcome.status)).toStrictEqual([row.outcome]);
  },
);

test('it admits an imp whose priority name matches the patterns into the RAM kept for priority imps', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['agent-a', 'imp-build-a'],
    awake: [{ id: 'agent-a', rssMib: 600 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

  await expect(
    governor.admit({
      vmId: 'imp-build-a',
      id: 'imp-build-a',
      name: 'imp-build-a',
      priorityName: 'chat-notes',
      reserveMib: 300,
      memoryMib: 600,
    }),
  ).resolves.toBeUndefined();
});

test('it grows an imp admitted under a priority name into the RAM kept for priority imps', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['agent-a', 'v_build'],
    awake: [{ id: 'agent-a', rssMib: 550 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

  await governor.admit({
    vmId: 'v_build',
    id: 'build',
    name: 'imp-build-a',
    priorityName: 'chat-notes',
    reserveMib: 100,
    memoryMib: 600,
  });

  host.markAdmitted('v_build');
  host.applyChange({ kind: 'rss', id: 'v_build', mib: 100 }, governor);

  await expect(
    governor.admitGrow({ vmId: 'v_build', id: 'build', name: 'imp-build-a', mib: 100 }),
  ).resolves.toBeTrue();
});

test('it counts the RAM of an awake imp admitted under a priority name against the kept RAM', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['agent-a', 'imp-build-a'],
    awake: [{ id: 'agent-a', rssMib: 300 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  await governor.admit({
    vmId: 'imp-build-a',
    id: 'imp-build-a',
    name: 'imp-build-a',
    priorityName: 'chat-notes',
    reserveMib: 300,
    memoryMib: 600,
  });

  host.markAdmitted('imp-build-a');
  host.applyChange({ kind: 'rss', id: 'imp-build-a', mib: 300 }, governor);
  host.applyChange({ kind: 'tick', durationMs: 60_000 }, governor);

  const usage = await governor.readUsage();

  expect(usage.priorityKeptMib).toBe(100);
});

test('it sleeps no priority imp to make room for an imp outside the priority patterns', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['chat-a', 'agent-a', 'agent-b'],
    awake: [
      { id: 'chat-a', rssMib: 300 },
      { id: 'agent-a', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  await governor.admit({
    vmId: 'agent-b',
    id: 'agent-b',
    name: 'agent-b',
    reserveMib: 400,
    memoryMib: 600,
  });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['agent-a']);
});

test('it keeps the pool for priority imps while a priority imp on 4 KiB pages uses all their RAM', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['chat-a', 'agent-a'],
    awake: [{ id: 'chat-a', rssMib: 400 }],
    hugePool: { totalMib: 2048, freeMib: 2048 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  await expect(
    governor.admit({
      vmId: 'agent-a',
      id: 'agent-a',
      name: 'agent-a',
      reserveMib: 512,
      memoryMib: 1800,
      hugePagesMib: 1800,
    }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message:
      "not enough 2 MiB pages: 0 of the host's 2048 MiB pool in use or promised to awake imps and 400 MiB kept for priority imps (chat-*), 1800 MiB requested",
  });
});

test('it refuses an imp on 4 KiB pages that would take the RAM kept outside the pool, and names that RAM', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['agent-a', 'agent-b'],
    awake: [{ id: 'agent-a', rssMib: 400 }],
    hugePool: { totalMib: 3000, freeMib: 3000 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

  await expect(
    governor.admit({
      vmId: 'agent-b',
      id: 'agent-b',
      name: 'agent-b',
      reserveMib: 300,
      memoryMib: 600,
    }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message:
      'not enough RAM outside the huge page pool: 400 of 1000 MiB in use and 400 MiB kept for priority imps (chat-*), 300 MiB requested on 4 KiB pages, and no idle imp left to sleep',
  });
});

test('it admits an elastic imp outside the patterns on 4 KiB pages when the host keeps no priority RAM outside the pool', async () => {
  const host = createStubGovernedHost({
    budgetMib: 26_624,
    ids: ['chat-a', 'chat-b', 'agent-a', 'chat-c'],
    awake: [
      { id: 'chat-a', rssMib: 2080, hugePagesMib: 2048, hugetlbMib: 2048 },
      { id: 'chat-b', rssMib: 1040, hugePagesMib: 1024, hugetlbMib: 1024 },
    ],
    hugePool: { totalMib: 20_480, freeMib: 17_408 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 6144, patterns: ['chat-*'], ordinaryMib: 0 },
  });

  await governor.admit({
    vmId: 'agent-a',
    id: 'agent-a',
    name: 'agent-a',
    reserveMib: 1024,
    memoryMib: 2048,
  });

  expect(governor.isAdmitted('agent-a')).toBeTrue();
});

test('it keeps all the priority RAM outside the pool too when the host sets no part for there', async () => {
  const host = createStubGovernedHost({
    budgetMib: 26_624,
    ids: ['chat-a', 'chat-b', 'agent-a', 'chat-c'],
    awake: [
      { id: 'chat-a', rssMib: 2080, hugePagesMib: 2048, hugetlbMib: 2048 },
      { id: 'chat-b', rssMib: 1040, hugePagesMib: 1024, hugetlbMib: 1024 },
    ],
    hugePool: { totalMib: 20_480, freeMib: 17_408 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 6144, patterns: ['chat-*'] },
  });

  await expect(
    governor.admit({
      vmId: 'agent-a',
      id: 'agent-a',
      name: 'agent-a',
      reserveMib: 1024,
      memoryMib: 2048,
    }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message:
      'not enough RAM outside the huge page pool: 48 of 6144 MiB in use and 6096 MiB kept for priority imps (chat-*), 1024 MiB requested on 4 KiB pages, and no idle imp left to sleep',
  });
});

test('it admits a priority imp on 4 KiB pages into the RAM kept for it outside the pool', async () => {
  const host = createStubGovernedHost({
    budgetMib: 26_624,
    ids: ['chat-a', 'chat-b', 'agent-a', 'chat-c'],
    awake: [
      { id: 'chat-a', rssMib: 2080, hugePagesMib: 2048, hugetlbMib: 2048 },
      { id: 'chat-b', rssMib: 1040, hugePagesMib: 1024, hugetlbMib: 1024 },
    ],
    hugePool: { totalMib: 20_480, freeMib: 17_408 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 6144, patterns: ['chat-*'] },
  });

  await governor.admit({
    vmId: 'chat-c',
    id: 'chat-c',
    name: 'chat-c',
    reserveMib: 1024,
    memoryMib: 2048,
  });

  expect(governor.isAdmitted('chat-c')).toBeTrue();
});

test('it sleeps an idle imp outside the patterns for a priority imp on 4 KiB pages when it keeps no priority RAM outside the pool', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['chat-a', 'agent-a', 'chat-b'],
    awake: [
      { id: 'chat-a', rssMib: 1040, hugePagesMib: 1024, hugetlbMib: 1024 },
      { id: 'agent-a', rssMib: 900 },
    ],
    hugePool: { totalMib: 3000, freeMib: 1976 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 1024, patterns: ['chat-*'], ordinaryMib: 0 },
  });

  await governor.admit({
    vmId: 'chat-b',
    id: 'chat-b',
    name: 'chat-b',
    reserveMib: 500,
    memoryMib: 500,
  });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['agent-a']);
});

test("it counts a priority imp's pool pages as kept after its RAM reservation expires", async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['agent-a', 'chat-a', 'agent-b'],
    awake: [{ id: 'agent-a', rssMib: 512, hugePagesMib: 512, hugetlbMib: 512 }],
    hugePool: { totalMib: 2048, freeMib: 1536 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 1024, patterns: ['chat-*'] },
  });

  await governor.admit({
    vmId: 'chat-a',
    id: 'chat-a',
    name: 'chat-a',
    reserveMib: 256,
    memoryMib: 512,
    hugePagesMib: 512,
  });

  host.applyChange({ kind: 'tick', durationMs: 20_001 }, governor);

  await governor.readUsage();

  await expect(
    governor.admit({
      vmId: 'agent-b',
      id: 'agent-b',
      name: 'agent-b',
      reserveMib: 256,
      memoryMib: 512,
      hugePagesMib: 512,
    }),
  ).resolves.toBeUndefined();
});

test('it refuses to grow an imp outside the priority patterns into the RAM kept for priority imps', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['agent-a'],
    awake: [{ id: 'agent-a', rssMib: 300 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  await expect(
    governor.admitGrow({ vmId: 'agent-a', id: 'agent-a', name: 'agent-a', mib: 400 }),
  ).resolves.toBeFalse();
});

test('it grows a priority imp into the RAM kept for priority imps', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['chat-a', 'agent-a'],
    awake: [
      { id: 'chat-a', rssMib: 300 },
      { id: 'agent-a', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

  await expect(
    governor.admitGrow({ vmId: 'chat-a', id: 'chat-a', name: 'chat-a', mib: 400 }),
  ).resolves.toBeTrue();
});

test('it sleeps no priority imp to grow an imp outside the priority patterns', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['chat-a', 'agent-b', 'agent-a'],
    awake: [
      { id: 'chat-a', rssMib: 300 },
      { id: 'agent-b', rssMib: 300 },
      { id: 'agent-a', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  await governor.admitGrow({ vmId: 'agent-a', id: 'agent-a', name: 'agent-a', mib: 100 });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['agent-b']);
});

test('it sleeps an idle priority imp to grow another priority imp', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['chat-b', 'agent-a', 'chat-a'],
    awake: [
      { id: 'chat-b', rssMib: 300 },
      { id: 'agent-a', rssMib: 300 },
      { id: 'chat-a', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

  await governor.admitGrow({ vmId: 'chat-a', id: 'chat-a', name: 'chat-a', mib: 200 });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['chat-b']);
});

test('it sleeps an idle priority imp to make room for another priority imp', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['chat-a', 'agent-a', 'chat-b'],
    awake: [
      { id: 'chat-a', rssMib: 300 },
      { id: 'agent-a', rssMib: 300 },
    ],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

  await governor.admit({
    vmId: 'chat-b',
    id: 'chat-b',
    name: 'chat-b',
    reserveMib: 600,
    memoryMib: 600,
  });

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['chat-a']);
});

test('it counts an admitted priority imp that is not awake yet against the RAM kept for priority imps', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['agent-a', 'chat-a', 'agent-b'],
    awake: [{ id: 'agent-a', rssMib: 300 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  host.applyChange({ kind: 'busy', id: 'agent-a', on: true }, governor);

  await governor.admit({
    vmId: 'chat-a',
    id: 'chat-a',
    name: 'chat-a',
    reserveMib: 400,
    memoryMib: 600,
  });

  await expect(
    governor.admit({
      vmId: 'agent-b',
      id: 'agent-b',
      name: 'agent-b',
      reserveMib: 300,
      memoryMib: 600,
    }),
  ).resolves.toBeUndefined();
});

test('it sleeps a priority imp like any other imp while measured use is over the budget', async () => {
  const host = createStubGovernedHost({
    budgetMib: 500,
    ids: ['chat-a'],
    awake: [{ id: 'chat-a', rssMib: 600 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 400, patterns: ['chat-*'] },
  });

  await governor.enforce();

  expect(host.sleepCalls.map((call) => call.id)).toStrictEqual(['chat-a']);
});

test('it grows a guest on 2 MiB pages whatever the RAM outside the pool holds', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['grower', 'small'],
    awake: [
      { id: 'grower', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 },
      { id: 'small', rssMib: 950 },
    ],
    hugePool: { totalMib: 3000, freeMib: 2744 },
  });

  const governor = createRamGovernor({ ...host.deps });

  const grown = await governor.admitGrow({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 260,
  });

  expect(grown).toBeTrue();
  expect(host.sleepCalls).toBeEmpty();
});

test('it refuses a grow of a guest on 2 MiB pages whose pool pages something else took', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['grower'],
    awake: [{ id: 'grower', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 3000, freeMib: 512 },
  });

  const governor = createRamGovernor({ ...host.deps });

  const grown = await governor.admitGrow({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 260,
  });

  expect(grown).toBeFalse();
});

test('it keeps the pool pages of a grow from a boot that asks for them at the same time', async () => {
  // the grow is more than the 176 MiB left outside the pool
  const host = createStubGovernedHost({
    budgetMib: 1200,
    ids: ['grower', 'x'],
    awake: [{ id: 'grower', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 1024, freeMib: 768 },
  });

  const governor = createRamGovernor({ ...host.deps });

  const [grown, booted] = await Promise.allSettled([
    governor.admitGrow({ vmId: 'grower', id: 'grower', name: 'grower', mib: 260 }),
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 64,
      memoryMib: 128,
      hugePagesMib: 128,
    }),
  ]);

  expect(grown).toStrictEqual({ status: 'fulfilled', value: true });
  expect(booted).toMatchObject({ status: 'rejected', reason: { code: 'RAM_BUDGET_EXCEEDED' } });
});

test('it asks the pool only for what a VM that resumes does not hold yet', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['resumed'],
    awake: [{ id: 'resumed', rssMib: 800, hugePagesMib: 1024, hugetlbMib: 768 }],
    hugePool: { totalMib: 1024, freeMib: 256 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await expect(
    governor.admit({
      vmId: 'resumed',
      id: 'resumed',
      name: 'resumed',
      reserveMib: 512,
      memoryMib: 1024,
      hugePagesMib: 1024,
      maySleepImps: false,
    }),
  ).resolves.toBeUndefined();
});

test('it takes the pages of a VM that no awake imp holds off its charge', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['orphan'],
    awake: [],
    hugePool: { totalMib: 1024, freeMib: 256 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      hugePages: {
        readMappedMib: () => Promise.resolve(null),
        readPool: () => ({ totalMib: 1024, freeMib: 256 }),
        readHugetlbMib: () => Promise.resolve(768),
      },
    },
  });

  await expect(
    governor.admit({
      vmId: 'v_orphan',
      id: 'orphan',
      name: 'orphan',
      reserveMib: 512,
      memoryMib: 1024,
      hugePagesMib: 1024,
      maySleepImps: false,
      handle: buildFirecrackerHandle('v_orphan'),
    }),
  ).resolves.toBeUndefined();
});

test('it counts once the pages that an awake guest gives back while the pool is read', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['shrinking', 'x'],
    awake: [{ id: 'shrinking', rssMib: 300, hugePagesMib: 512, hugetlbMib: 384 }],
    hugePool: { totalMib: 512, freeMib: 128 },
  });

  // the guest gives back all 384 MiB between the first read of its pages and the read of the pool
  const pool = { totalMib: 512, freeMib: 128 };
  const held = { mib: 384 };

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      hugePages: {
        readMappedMib: () => Promise.resolve(null),
        readPool: () => ({ ...pool }),
        readHugetlbMib: () => {
          const mib = held.mib;

          pool.freeMib = 512;
          held.mib = 0;

          return Promise.resolve(mib);
        },
      },
    },
  });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 64,
      memoryMib: 128,
      hugePagesMib: 128,
    }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

test('it keeps the pool charge of an awake guest whose page type was never recorded', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['unrecorded', 'x'],
    awake: [],
    hugePool: { totalMib: 768, freeMib: 768 },
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.admit({
    vmId: 'unrecorded',
    id: 'unrecorded',
    name: 'unrecorded',
    reserveMib: 64,
    memoryMib: 512,
    hugePagesMib: 512,
  });

  // awake, and listed with no pool charge, as when the write of its page type failed
  host.markAdmitted('unrecorded');

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 64,
      memoryMib: 512,
      hugePagesMib: 512,
    }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

test('it counts the whole charge of an awake guest that gives pages back and takes others while the pool is read', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['moving', 'x'],
    awake: [{ id: 'moving', rssMib: 300, hugePagesMib: 512, hugetlbMib: 384 }],
    hugePool: { totalMib: 512, freeMib: 128 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      hugePages: {
        // both reads of the guest see 384 MiB, and the pool is read while the guest holds none of it
        readMappedMib: () => Promise.resolve(null),
        readPool: () => ({ totalMib: 512, freeMib: 512 }),
        readHugetlbMib: () => Promise.resolve(384),
      },
    },
  });

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 64,
      memoryMib: 128,
      hugePagesMib: 128,
    }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

test('it counts once the pages that an awake guest with no recorded page type holds', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['unrecorded', 'x'],
    awake: [],
    hugePool: { totalMib: 768, freeMib: 768 },
  });

  const pool = { totalMib: 768, freeMib: 768 };
  const held = { mib: 0 };

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      hugePages: {
        readMappedMib: () => Promise.resolve(null),
        readPool: () => ({ ...pool }),
        readHugetlbMib: () => Promise.resolve(held.mib),
      },
    },
  });

  await governor.admit({
    vmId: 'unrecorded',
    id: 'unrecorded',
    name: 'unrecorded',
    reserveMib: 64,
    memoryMib: 512,
    hugePagesMib: 512,
  });

  host.markAdmitted('unrecorded');

  held.mib = 256;
  pool.freeMib = 512;

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 64,
      memoryMib: 256,
      hugePagesMib: 256,
    }),
  ).resolves.toBeUndefined();
});

test('it refuses a boot the pages that a grow of an elastic pool imp claimed at the same time', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['grower', 'x'],
    awake: [{ id: 'grower', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 768, freeMib: 512 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.beginPoolReading('grower')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'grower',
    handle: buildFirecrackerHandle('grower'),
  });

  const [grown, booted] = await Promise.allSettled([
    governor.admitGrow({
      vmId: 'grower',
      id: 'grower',
      name: 'grower',
      mib: 260,
      pool: { baseMib: 256, toPluggedMib: 256 },
    }),
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 64,
      memoryMib: 384,
      hugePagesMib: 384,
    }),
  ]);

  expect(grown).toStrictEqual({ status: 'fulfilled', value: true });
  expect(booted).toMatchObject({ status: 'rejected', reason: { code: 'RAM_BUDGET_EXCEEDED' } });
  expect(host.poolCaps).toStrictEqual(new Map([['grower', 256]]));
});

test('it gives the last pool pages to one of two grows that ask at once, and sleeps no imp', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'b'],
    awake: [
      { id: 'a', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 },
      { id: 'b', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 },
    ],
    hugePool: { totalMib: 768, freeMib: 256 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.beginPoolReading('a')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'a',
    handle: buildFirecrackerHandle('a'),
  });

  await governor.beginPoolReading('b')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'b',
    handle: buildFirecrackerHandle('b'),
  });

  const grown = await Promise.all(
    ['a', 'b'].map((id) =>
      governor.admitGrow({
        vmId: id,
        id,
        name: id,
        mib: 260,
        pool: { baseMib: 256, toPluggedMib: 256 },
      }),
    ),
  );

  expect(grown).toStrictEqual([true, false]);
  expect(host.sleepCalls).toBeEmpty();
});

test('it takes spare memory from idle pool imps before it refuses a grow, and grows once one gives pages back', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['grower', 'idle'],
    awake: [
      { id: 'grower', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 },
      { id: 'idle', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 512 },
    ],
    hugePool: { totalMib: 768, freeMib: 0 },
    isPoolCapped: true,
  });

  const reclaimed: string[] = [];

  const governor = createRamGovernor({
    ...host.deps,
    reclaimPool: (excludeId) => {
      reclaimed.push(excludeId);

      return Promise.resolve(0);
    },
  });

  await governor.beginPoolReading('grower')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'grower',
    handle: buildFirecrackerHandle('grower'),
  });

  await governor.beginPoolReading('idle')({
    baseMib: 256,
    pluggedMib: 256,
    requestedMib: 256,
    id: 'idle',
    handle: buildFirecrackerHandle('idle'),
  });

  const grow = {
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 260,
    pool: { baseMib: 256, toPluggedMib: 256 },
  };

  const refused = await governor.admitGrow(grow);

  host.findImp('idle').hugetlbMib = 256;

  Object.assign(host.deps.host.hugePages ?? {}, {
    readMappedMib: () => Promise.resolve(null),
    readPool: () => ({ totalMib: 768, freeMib: 256 }),
  });

  await governor.beginPoolReading('idle')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'idle',
    handle: buildFirecrackerHandle('idle'),
  });

  const grown = await governor.admitGrow(grow);

  expect({ refused, grown, reclaimed }).toStrictEqual({
    refused: false,
    grown: true,
    reclaimed: ['grower'],
  });
});

test("it counts a priority imp's promise against the priority share, and keeps a grow out of the rest of it", async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['vip', 'grower'],
    awake: [
      { id: 'vip', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 },
      { id: 'grower', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 },
    ],
    hugePool: { totalMib: 1024, freeMib: 512 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor({ ...host.deps, priority: { mib: 512, patterns: ['vip'] } });

  await governor.beginPoolReading('vip')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'vip',
    handle: buildFirecrackerHandle('vip'),
  });

  await governor.beginPoolReading('grower')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'grower',
    handle: buildFirecrackerHandle('grower'),
  });

  // the vip's promise of 256 and the 256 kept beside it leave 512
  const tooFar = await governor.admitGrow({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 520,
    pool: { baseMib: 256, toPluggedMib: 512 },
  });

  const within = await governor.admitGrow({
    vmId: 'grower',
    id: 'grower',
    name: 'grower',
    mib: 260,
    pool: { baseMib: 256, toPluggedMib: 256 },
  });

  expect({ tooFar, within }).toStrictEqual({ tooFar: false, within: true });
});

test('it counts a running elastic pool imp at its maximum until it reads it', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['unread', 'x'],
    awake: [{ id: 'unread', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 1536, freeMib: 1280 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor({ ...host.deps });

  const boot = {
    vmId: 'x',
    id: 'x',
    name: 'x',
    reserveMib: 64,
    memoryMib: 768,
    hugePagesMib: 768,
  };

  await expect(governor.admit(boot)).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  await governor.beginPoolReading('unread')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'unread',
    handle: buildFirecrackerHandle('unread'),
  });

  await expect(governor.admit(boot)).resolves.toBeUndefined();
});

test('it charges an elastic pool imp its maximum on a host that cannot cap its pool pages', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'b'],
    awake: [],
    hugePool: { totalMib: 1024, freeMib: 1024 },
  });

  const governor = createRamGovernor({ ...host.deps });
  const boot = { reserveMib: 64, memoryMib: 768, hugePagesMib: 768, elasticPoolMib: 256 };

  await governor.admit({ vmId: 'v_a', ...boot, id: 'a', name: 'a' });

  await expect(governor.admit({ vmId: 'v_b', ...boot, id: 'b', name: 'b' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });
});

test('it refuses the charge of a full snapshot that the pool has no room for, and keeps the promise', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['dev'],
    awake: [{ id: 'dev', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 512, freeMib: 256 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.beginPoolReading('dev')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'dev',
    handle: buildFirecrackerHandle('dev'),
  });

  await expect(
    governor.commitPool({ vmId: 'dev', id: 'dev', name: 'dev', mib: 1024 }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });

  expect(host.poolCaps).toStrictEqual(new Map([['dev', 256]]));
});

test('it installs the pool cap needed by a snapshot even when a grow already booked those pages', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['dev'],
    awake: [{ id: 'dev', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 1024, freeMib: 768 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor(host.deps);
  const owner = { vmId: 'dev', id: 'dev', name: 'dev' };

  await governor.beginPoolReading('dev')({
    id: 'dev',
    handle: buildFirecrackerHandle('dev'),
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
  });

  await expect(
    governor.admitGrow({ ...owner, mib: 260, pool: { baseMib: 256, toPluggedMib: 256 } }),
  ).resolves.toBeTrue();

  const before = host.poolCaps.get('dev');

  await governor.commitPool({ ...owner, mib: 512 });

  const snapshot = host.poolCaps.get('dev');

  governor.releaseGrow('dev');

  expect([before, snapshot, host.poolCaps.get('dev')]).toStrictEqual([256, 512, 512]);
});

test('it raises the cap of an elastic pool imp to all a full snapshot may read', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['dev'],
    awake: [{ id: 'dev', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 1024, freeMib: 768 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.beginPoolReading('dev')({
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    id: 'dev',
    handle: buildFirecrackerHandle('dev'),
  });

  await governor.commitPool({ vmId: 'dev', id: 'dev', name: 'dev', mib: 1024 });

  expect(host.poolCaps).toStrictEqual(new Map([['dev', 1024]]));
});

test('it charges an elastic pool imp its maximum where its cap cannot be written', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['a', 'b'],
    awake: [],
    hugePool: { totalMib: 1024, freeMib: 1024 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      poolCap: { setMib: () => false, probeCapped: () => Promise.resolve(false) },
    },
  });

  const boot = { reserveMib: 64, memoryMib: 768, hugePagesMib: 768, elasticPoolMib: 256 };

  await governor.admit({ vmId: 'v_a', ...boot, id: 'a', name: 'a' });

  await expect(governor.admit({ vmId: 'v_b', ...boot, id: 'b', name: 'b' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });
});

test('it refuses an elastic pool imp that it cannot cap when the pool holds its promise and not its maximum', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['dev'],
    awake: [],
    hugePool: { totalMib: 512, freeMib: 512 },
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      poolCap: { setMib: () => false, probeCapped: () => Promise.resolve(false) },
    },
  });

  const boot = { reserveMib: 64, memoryMib: 768, hugePagesMib: 768, elasticPoolMib: 256 };

  await expect(
    governor.admit({ vmId: 'v_dev', ...boot, id: 'dev', name: 'dev' }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });
});

test('it keeps a grow out of the priority share while a priority imp shrinks under its check', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['peer', 'other'],
    awake: [
      { id: 'peer', rssMib: 300, hugePagesMib: 1024 },
      { id: 'other', rssMib: 300, hugePagesMib: 1024 },
    ],
    hugePool: { totalMib: 1024, freeMib: 1024 },
    isPoolCapped: true,
  });

  // the third list of the grow is the second of its pool check's two reads
  const lists = { count: Number.NEGATIVE_INFINITY, shrink: () => Promise.resolve() };

  const governor = createRamGovernor({
    ...host.deps,
    priority: { mib: 512, patterns: ['peer'] },
    listAwake: async () => {
      lists.count += 1;

      if (lists.count === 3) {
        await lists.shrink();
      }

      return host.deps.listAwake();
    },
  });

  const peer = { id: 'peer', handle: buildFirecrackerHandle('peer'), baseMib: 256 };

  await governor.beginPoolReading(peer.handle.vmId)({
    ...peer,
    pluggedMib: 256,
    requestedMib: 256,
  });

  await governor.beginPoolReading('other')({
    id: 'other',
    handle: buildFirecrackerHandle('other'),
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
  });

  lists.count = 0;

  lists.shrink = () =>
    governor.beginPoolReading(peer.handle.vmId)({ ...peer, pluggedMib: 0, requestedMib: 0 });

  const isGrown = await governor.admitGrow({
    vmId: 'other',
    id: 'other',
    name: 'other',
    mib: 512,
    pool: { baseMib: 256, toPluggedMib: 512 },
  });

  expect(isGrown).toBeFalse();

  expect(host.poolCaps).toStrictEqual(
    new Map([
      ['peer', 256],
      ['other', 256],
    ]),
  );
});

test('it keeps the whole charge of a VM outside its cgroup through a settle and a grow', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['stray', 'x'],
    awake: [{ id: 'stray', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 1024, freeMib: 768 },
    isPoolCapped: true,
    outsideCap: ['stray'],
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.beginPoolReading('stray')({
    id: 'stray',
    handle: buildFirecrackerHandle('stray'),
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
  });

  const isGrown = await governor.admitGrow({
    vmId: 'stray',
    id: 'stray',
    name: 'stray',
    mib: 130,
    pool: { baseMib: 256, toPluggedMib: 128 },
  });

  expect(isGrown).toBeTrue();

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 64,
      memoryMib: 256,
      hugePagesMib: 256,
    }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

test('it takes the promise of a grow back when the check of the RAM throws', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['dev'],
    awake: [{ id: 'dev', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 1024, freeMib: 768 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      readResidentRam: () => Promise.reject(new Error('cannot read the RAM')),
      readVmRam: () => Promise.reject(new Error('cannot read the RAM')),
    },
  });

  await governor.beginPoolReading('dev')({
    id: 'dev',
    handle: buildFirecrackerHandle('dev'),
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
  });

  const grow = {
    vmId: 'dev',
    id: 'dev',
    name: 'dev',
    mib: 260,
    pool: { baseMib: 256, toPluggedMib: 256 },
  };

  await expect(governor.admitGrow(grow)).rejects.toThrow('cannot read the RAM');

  expect(host.poolCaps).toStrictEqual(new Map([['dev', 256]]));
});

test('it keeps the promise of a shrunk guest whose pool pages cannot be counted', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['dev'],
    awake: [{ id: 'dev', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 1024, freeMib: 768 },
    isPoolCapped: true,
  });

  const reading: { heldMib: number | null } = { heldMib: 256 };

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      hugePages: {
        readMappedMib: () => Promise.resolve(null),
        readPool: () => ({ totalMib: 1024, freeMib: 768 }),
        readHugetlbMib: () => Promise.resolve(reading.heldMib),
      },
    },
  });

  const dev = { id: 'dev', handle: buildFirecrackerHandle('dev'), baseMib: 256 };

  await governor.beginPoolReading(dev.handle.vmId)({ ...dev, pluggedMib: 256, requestedMib: 256 });

  reading.heldMib = null;

  await governor.beginPoolReading(dev.handle.vmId)({ ...dev, pluggedMib: 0, requestedMib: 0 });

  expect(host.poolCaps).toStrictEqual(new Map([['dev', 512]]));
});

test('it counts once the pages that a VM which outlived its stop still holds', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['stuck', 'x'],
    awake: [{ id: 'stuck', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 256 }],
    hugePool: { totalMib: 1280, freeMib: 1024 },
    isPoolCapped: true,
  });

  const held = new Map([['stuck', 256]]);

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      hugePages: {
        readMappedMib: () => Promise.resolve(null),
        readPool: () => ({ totalMib: 1280, freeMib: 1024 }),
        readHugetlbMib: (vm) => Promise.resolve(held.get(vm.vmId) ?? 0),
      },
    },
  });

  const handle = buildFirecrackerHandle('stuck');

  await governor.beginPoolReading(handle.vmId)({
    id: 'stuck',
    handle,
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
  });

  governor.observeSurvivor(
    buildMockImpRecord({ id: 'stuck', maxMemoryMib: 1024 }),
    handle.vmId,
    1024,
  );

  host.findImp('stuck').awake = false;

  await expect(
    governor.admit({
      vmId: 'x',
      id: 'x',
      name: 'x',
      reserveMib: 64,
      memoryMib: 256,
      hugePagesMib: 256,
    }),
  ).resolves.toBeUndefined();
});

test('it charges a guest whose VM outlived its stop until the release', async () => {
  const host = createStubGovernedHost({
    budgetMib: 4000,
    ids: ['stuck', 'x'],
    awake: [{ id: 'stuck', rssMib: 300, hugePagesMib: 1024, hugetlbMib: 0 }],
    hugePool: { totalMib: 512, freeMib: 512 },
    isPoolCapped: true,
  });

  const governor = createRamGovernor({ ...host.deps });

  await governor.beginPoolReading('stuck')({
    id: 'stuck',
    handle: buildFirecrackerHandle('stuck'),
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
  });

  governor.observeSurvivor(buildMockImpRecord({ id: 'stuck', maxMemoryMib: 1024 }), 'stuck', 1024);

  // an imp in error is not awake
  host.findImp('stuck').awake = false;

  const boot = {
    vmId: 'x',
    id: 'x',
    name: 'x',
    reserveMib: 64,
    memoryMib: 512,
    hugePagesMib: 512,
  };

  await expect(governor.admit(boot)).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  const heldCap = host.poolCaps.get('stuck');

  governor.release('stuck');

  await governor.admit(boot);

  expect({ heldCap, cap: host.poolCaps.get('stuck') }).toStrictEqual({
    heldCap: 256,
    cap: null,
  });
});

test('it charges every VM of a parked removal until the host proves them gone', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['willow', 'alder'],
    awake: [{ id: 'willow', rssMib: 300 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    listAwake: async () => {
      const rows = await host.deps.listAwake();

      // A restore child has its own handle even when the row still names the old VM.
      return rows.flatMap((imp) => [
        imp,
        { ...imp, handle: buildFirecrackerHandle('child'), unmeasuredMib: 512 },
      ]);
    },
    isBusy: () => true,
  });

  const usage = await governor.readUsage();

  const request = { vmId: 'alder', id: 'alder', name: 'alder', reserveMib: 256, memoryMib: 512 };

  expect(usage.usedMib).toBe(812);

  await expect(governor.admit(request)).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  expect(host.sleepCalls).toBeEmpty();

  host.applyChange({ kind: 'stop', id: 'willow' }, governor);

  await expect(governor.admit(request)).resolves.toBeUndefined();
});

test('#readFit answers what a grant then does on any host whose guests hold no spare memory', async () => {
  const ids = ['a', 'b', 'c', 'vip-d', 'vip-e', 'vip-f'];
  const arbitraries = buildStubGovernedHostArbitraries(ids);

  const awakeArb = fc.uniqueArray(
    fc.record({
      id: fc.constantFrom(...ids),
      rssMib: fc.integer({ min: 0, max: 400 }),
      hugePagesMib: fc.constantFrom(0, 0, 200),
    }),
    { selector: (imp) => imp.id, maxLength: ids.length },
  );

  const changeArb = arbitraries.change.filter(
    (change) => change.kind !== 'spare' && change.kind !== 'failSleep',
  );

  const opArb = fc.oneof(arbitraries.admit, changeArb);

  const askArb = fc.record({
    name: fc.constantFrom('new', 'vip-new'),
    reserveMib: fc.integer({ min: 50, max: 700 }),
    extraMib: fc.integer({ min: 0, max: 600 }),
    isOnPool: fc.boolean(),
  });

  const caseArb = fc.record({
    awake: awakeArb,
    ops: fc.array(opArb, { maxLength: 12 }),
    ask: askArb,
    poolMib: fc.constantFrom(0, 400),
    priority: fc.constantFrom(null, { mib: 300, patterns: ['vip-*'] }),
  });

  const fitProperty = fc.asyncProperty(caseArb, async (drawn) => {
    const host = createStubGovernedHost({
      budgetMib: 1000,
      ids: [...ids, 'v_new'],
      awake: drawn.awake,
      hugePool: { totalMib: drawn.poolMib, freeMib: drawn.poolMib },
    });

    const governor = createRamGovernor({
      ...host.deps,
      priority: drawn.priority,
      trySleep: async (id, reason) => {
        const refused = await host.deps.trySleep(id, reason);

        if (refused === null) {
          governor.release(id);
        }

        return refused;
      },
    });

    for (const op of drawn.ops) {
      if (op.kind !== 'admit') {
        host.applyChange(op, governor);
      } else if (!host.findImp(op.id).awake) {
        const outcome = await toSettledResult(
          governor.admit({
            vmId: op.id,
            id: op.id,
            name: op.id,
            reserveMib: op.reserveMib,
            memoryMib: op.reserveMib + op.extraMib,
          }),
        );

        if (outcome.status === 'fulfilled') {
          host.markAdmitted(op.id);
        }
      }
    }

    const ask = drawn.ask;
    const memoryMib = ask.reserveMib + ask.extraMib;

    const request = {
      reserveMib: ask.reserveMib,
      memoryMib,
      ...(ask.isOnPool && { hugePagesMib: memoryMib }),
    };

    const callsBefore = host.sleepCalls.length;

    const usageBefore = await governor.readUsage();
    const fit = await toSettledResult(governor.readFit({ ...request, priorityName: ask.name }));
    const usageAfter = await governor.readUsage();

    expect(host.sleepCalls).toHaveLength(callsBefore);
    expect(usageAfter).toStrictEqual(usageBefore);

    const grant = await toSettledResult(
      governor.admit({ ...request, vmId: 'v_new', id: 'new', name: ask.name }),
    );

    const granted: MemoryFit = host.sleepCalls.length > callsBefore ? 'after-sleep' : 'now';

    const expected =
      grant.status === 'fulfilled' ? { status: 'fulfilled' as const, value: granted } : grant;

    expect(fit).toStrictEqual(expected);
  });

  // 1000 runs grew a CI test worker by up to 141 MiB, past the unit lane's 100 MiB test memory limit
  await fc.assert(fitProperty, { numRuns: 200 });
});

test('#readFit answers "now" only when a grant then sleeps nobody, on any host whose guests may hold spare memory', async () => {
  const ids = ['a', 'b', 'c', 'vip-d', 'vip-e', 'vip-f'];
  const arbitraries = buildStubGovernedHostArbitraries(ids);

  const caseArb = fc.record({
    awake: arbitraries.awake,
    changes: fc.array(arbitraries.change, { maxLength: 12 }),
    name: fc.constantFrom('new', 'vip-new'),
    reserveMib: fc.integer({ min: 50, max: 700 }),
    extraMib: fc.integer({ min: 0, max: 600 }),
    pages: fc.constantFrom('ordinary', 'pool', 'elastic-pool'),
    poolMib: fc.constantFrom(0, 400, 800),
    isPoolCapped: fc.boolean(),
    priority: fc.constantFrom(null, { mib: 300, patterns: ['vip-*'] }),
  });

  const checked = { grants: 0 };

  const nowProperty = fc.asyncProperty(caseArb, async (drawn) => {
    const host = createStubGovernedHost({
      budgetMib: 1000,
      ids: [...ids, 'v_new'],
      awake: drawn.awake,
      hugePool: { totalMib: drawn.poolMib, freeMib: drawn.poolMib },
      isPoolCapped: drawn.isPoolCapped,
    });

    const governor = createRamGovernor({ ...host.deps, priority: drawn.priority });

    for (const change of drawn.changes) {
      host.applyChange(change, governor);
    }

    const memoryMib = drawn.reserveMib + drawn.extraMib;

    const request = {
      reserveMib: drawn.reserveMib,
      memoryMib,
      ...(drawn.pages !== 'ordinary' && { hugePagesMib: memoryMib }),
      ...(drawn.pages === 'elastic-pool' && { elasticPoolMib: drawn.reserveMib }),
    };

    const fit = await toSettledResult(governor.readFit({ ...request, priorityName: drawn.name }));

    // fc.pre here skipped about 3,400 cases a run, each one building a host and a governor, and grew
    // a CI test process past rig's 200 MiB limit, so each case that answers otherwise passes.
    if (fit.status === 'rejected' || fit.value !== 'now') {
      return;
    }

    const grant = await toSettledResult(
      governor.admit({ ...request, vmId: 'v_new', id: 'new', name: drawn.name }),
    );

    expect([grant, host.sleepCalls]).toStrictEqual([{ status: 'fulfilled', value: undefined }, []]);

    checked.grants += 1;
  });

  // Each of these asks fits an empty 1000 MiB host, so it answers "now" on every seed, and the grant
  // count below can't fall short when a seed draws few such cases. fast-check runs the examples
  // first, inside numRuns.
  type CaseArgs = typeof caseArb extends fc.Arbitrary<infer Case> ? [Case] : never;

  const grantableAsks = [50, 100, 150, 200].flatMap((reserveMib) =>
    (['ordinary', 'pool', 'elastic-pool'] as const).map((pages): CaseArgs => [
      {
        awake: [],
        changes: [],
        name: 'new',
        reserveMib,
        extraMib: 0,
        pages,
        poolMib: 800,
        isPoolCapped: false,
        priority: null,
      },
    ]),
  );

  // 1000 runs grew a CI test worker by up to 141 MiB, past the unit lane's 100 MiB test memory limit
  await fc.assert(nowProperty, { numRuns: 200, examples: grantableAsks });

  expect(checked.grants).toBeGreaterThanOrEqual(grantableAsks.length);
});

test('#readFit answers "after-sleep" on a host where only a sleep makes room', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['willow'],
    awake: [{ id: 'willow', rssMib: 700 }],
  });

  const governor = createRamGovernor({ ...host.deps });

  await expect(governor.readFit({ reserveMib: 500, memoryMib: 600 })).resolves.toBe('after-sleep');
});

test('#readFit answers "now" when the resident memory leaves room, as a grant does', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['willow'],
    awake: [{ id: 'willow', rssMib: 300 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    host: {
      ...host.deps.host,
      readVmRam: () => Promise.resolve({ ramMib: 900, hugetlbMib: 0 }),
    },
  });

  await expect(governor.readFit({ reserveMib: 500, memoryMib: 600 })).resolves.toBe('now');

  await governor.admit({
    vmId: 'alder',
    id: 'alder',
    name: 'alder',
    reserveMib: 500,
    memoryMib: 600,
  });

  expect(host.sleepCalls).toBeEmpty();
});

test('#readFit answers while a grant waits for an imp to fall asleep', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['willow', 'alder'],
    awake: [{ id: 'willow', rssMib: 700 }],
  });

  const gate = Promise.withResolvers<undefined>();
  const sleeping = Promise.withResolvers<undefined>();

  const governor = createRamGovernor({
    ...host.deps,
    trySleep: async (id, reason) => {
      sleeping.resolve(undefined);

      await gate.promise;

      return host.deps.trySleep(id, reason);
    },
  });

  const grant = governor.admit({
    vmId: 'alder',
    id: 'alder',
    name: 'alder',
    reserveMib: 500,
    memoryMib: 600,
  });

  onTestFinished(async () => {
    gate.resolve(undefined);

    await grant;
  });

  await sleeping.promise;

  await expect(governor.readFit({ reserveMib: 100, memoryMib: 200 })).resolves.toBe('now');
});

test('#readFit publishes nothing when it refuses', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['willow'],
    awake: [{ id: 'willow', rssMib: 700 }],
  });

  const events = buildStubEventWriter();
  const governor = createRamGovernor({ ...host.deps, events });

  host.applyChange({ kind: 'busy', id: 'willow', on: true }, governor);

  await expect(
    governor.readFit({ priorityName: 'alder', reserveMib: 500, memoryMib: 600 }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  expect(events.written).toBeEmpty();
});

test('it unplugs a guest that becomes idle while the controller lists elastic guests', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['maple', 'elm'],
    awake: [{ id: 'maple', rssMib: 700 }],
  });

  const governor = createRamGovernor({
    ...host.deps,
    tryUnplug: (ids) => {
      host.applyChange({ kind: 'busy', id: 'maple', on: false }, governor);

      return host.deps.tryUnplug(ids);
    },
  });

  host.applyChange({ kind: 'busy', id: 'maple', on: true }, governor);
  host.applyChange({ kind: 'spare', id: 'maple', mib: 300 }, governor);

  await governor.admit({ vmId: 'elm', id: 'elm', name: 'elm', reserveMib: 500, memoryMib: 600 });

  expect(host.sleepCalls).toBeEmpty();
  expect(host.findImp('maple').rssMib).toBe(400);
});
