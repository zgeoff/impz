import { expect, test } from 'bun:test';
import { buildRefused } from '../../core/tables/refused';
import { createStubGovernedHost } from './create-stub-governed-host';

test('it lists the awake imps, least recently active first by their start order', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b', 'c'],
    awake: [
      { id: 'b', rssMib: 100 },
      { id: 'a', rssMib: 200 },
    ],
  });

  const awake = await host.deps.listAwake();

  expect(awake).toStrictEqual([
    {
      id: 'a',
      name: 'a',
      attributes: { id: 'a', name: 'a', project: null, owner: null, labels: {} },
      handle: { vmm: 'firecracker', vmId: 'a' },
      lastActiveAt: 1,
      holdUntil: null,
      hugePagesMib: 0,
    },
    {
      id: 'b',
      name: 'b',
      attributes: { id: 'b', name: 'b', project: null, owner: null, labels: {} },
      handle: { vmm: 'firecracker', vmId: 'b' },
      lastActiveAt: 0,
      holdUntil: null,
      hugePagesMib: 0,
    },
  ]);
});

test('it lists a guest on 2 MiB pages with its memory and reads the pool pages it holds', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 100, hugePagesMib: 512, hugetlbMib: 70 }],
    hugePool: { totalMib: 1024, freeMib: 954 },
  });

  const awake = await host.deps.listAwake();

  const hugetlbMib = await host.deps.host.hugePages?.readHugetlbMib({
    vmm: 'firecracker',
    vmId: 'a',
  });

  expect(awake[0]?.hugePagesMib).toBe(512);
  expect(hugetlbMib).toBe(70);
  expect(host.deps.host.hugePages?.readPool()).toStrictEqual({ totalMib: 1024, freeMib: 954 });
});

test('it moves the pages a guest faults in during a read of its count from the pool to the guest', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 100, hugePagesMib: 512, hugetlbMib: 70, faultMibOnRead: 30 }],
    hugePool: { totalMib: 1024, freeMib: 954 },
  });

  const during = await host.deps.host.hugePages?.readHugetlbMib({ vmm: 'firecracker', vmId: 'a' });
  const after = await host.deps.host.hugePages?.readHugetlbMib({ vmm: 'firecracker', vmId: 'a' });

  expect(during).toBe(70);
  expect(after).toBe(100);
  expect(host.deps.host.hugePages?.readPool()).toStrictEqual({ totalMib: 1024, freeMib: 924 });
});

test('it moves the pages a guest faults in during every read of its count from the pool to the guest', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 100, hugePagesMib: 512, hugetlbMib: 70, faultMibOnEveryRead: 2 }],
    hugePool: { totalMib: 1024, freeMib: 954 },
  });

  const handle = { vmm: 'firecracker', vmId: 'a' } as const;

  const reads = [
    await host.deps.host.hugePages?.readHugetlbMib(handle),
    await host.deps.host.hugePages?.readHugetlbMib(handle),
    await host.deps.host.hugePages?.readHugetlbMib(handle),
  ];

  expect(reads).toStrictEqual([70, 72, 74]);
  expect(host.deps.host.hugePages?.readPool()).toStrictEqual({ totalMib: 1024, freeMib: 948 });
});

test('it reads no pool on a host given none', () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['a'], awake: [] });

  expect(host.deps.host.hugePages?.readPool()).toBeNull();
});

test('it lists a held imp with a hold that never expires', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  host.applyChange({ kind: 'hold', id: 'a', on: true }, { release: () => {} });

  const awake = await host.deps.listAwake();

  expect(awake[0]?.holdUntil).toBe(Number.MAX_SAFE_INTEGER);
});

test('it measures an awake imp', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  const ramMib = await host.deps.host.readVmRam({ vmm: 'firecracker', vmId: 'a' });

  expect(ramMib).toStrictEqual({ ramMib: 100, hugetlbMib: 0 });
});

test('it measures the pool pages of an awake imp on 2 MiB pages with its RAM', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 300, hugePagesMib: 512, hugetlbMib: 256 }],
    hugePool: { totalMib: 1024, freeMib: 768 },
  });

  const ramMib = await host.deps.host.readVmRam({ vmm: 'firecracker', vmId: 'a' });

  expect(ramMib).toStrictEqual({ ramMib: 300, hugetlbMib: 256 });
});

test('it measures nothing for an asleep imp', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  const ramMib = await host.deps.host.readVmRam({ vmm: 'firecracker', vmId: 'b' });

  expect(ramMib).toBeNull();
});

test('it counts every page an awake imp holds as resident', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  const residentMib = await host.deps.host.readResidentRam({ vmm: 'firecracker', vmId: 'a' });

  expect(residentMib).toStrictEqual({ ramMib: 100, hugetlbMib: 0 });
});

test('it counts nothing resident for an asleep imp', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  const residentMib = await host.deps.host.readResidentRam({ vmm: 'firecracker', vmId: 'b' });

  expect(residentMib).toBeNull();
});

test('it measures a dip on the next reading of an imp, and its resident count stays', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 900 }],
  });

  host.applyChange({ kind: 'dip', id: 'a', mib: 200 }, { release: () => {} });

  const ramMib = await host.deps.host.readVmRam({ vmm: 'firecracker', vmId: 'a' });
  const residentMib = await host.deps.host.readResidentRam({ vmm: 'firecracker', vmId: 'a' });

  expect(ramMib).toStrictEqual({ ramMib: 200, hugetlbMib: 0 });
  expect(residentMib).toStrictEqual({ ramMib: 900, hugetlbMib: 0 });
});

test('it measures an imp in full again after its dip', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 900 }],
  });

  host.applyChange({ kind: 'dip', id: 'a', mib: 200 }, { release: () => {} });

  await host.deps.host.readVmRam({ vmm: 'firecracker', vmId: 'a' });

  const ramMib = await host.deps.host.readVmRam({ vmm: 'firecracker', vmId: 'a' });

  expect(ramMib).toStrictEqual({ ramMib: 900, hugetlbMib: 0 });
});

test('it sleeps an awake imp the governor asks for', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  const refusal = await host.trySleep('a', 'budget');

  expect(refusal).toBeNull();
  expect(host.findImp('a').awake).toBeFalse();
  expect(host.sleepCalls).toStrictEqual([{ id: 'a', eligible: true, outcome: 'slept' }]);
});

test.each(['hold', 'busy'] as const)(
  'it refuses to sleep an imp with a %s and records the call',
  async (kind) => {
    const host = createStubGovernedHost({
      budgetMib: 1000,
      ids: ['a'],
      awake: [{ id: 'a', rssMib: 100 }],
    });

    host.applyChange({ kind, id: 'a', on: true }, { release: () => {} });

    const refusal = await host.trySleep('a', 'budget');

    expect(refusal).toStrictEqual(buildRefused('BUSY', 'It is in use.'));
    expect(host.sleepCalls).toStrictEqual([{ id: 'a', eligible: false, outcome: 'BUSY' }]);
  },
);

test('it fails the sleep of an imp whose snapshot fails and keeps it awake', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 100, failsSleep: true }],
  });

  const refusal = await host.trySleep('a', 'budget');

  expect(refusal).toStrictEqual(buildRefused('SLEEP_FAILED', 'Its snapshot failed.'));
  expect(host.findImp('a').awake).toBeTrue();
});

test.each([
  { code: 'BUSY', message: 'It is in use.' },
  { code: 'SLEEP_FAILED', message: 'Its snapshot failed.' },
  { code: 'DISK_FULL', message: 'The disk has no room.' },
] as const)(
  'it refuses with $code a sleep it was told to refuse and keeps the imp awake',
  async (row) => {
    const host = createStubGovernedHost({
      budgetMib: 1000,
      ids: ['a'],
      awake: [{ id: 'a', rssMib: 100 }],
    });

    host.refuseSleep('a', row.code);

    const refusal = await host.trySleep('a', 'budget');

    expect(refusal).toStrictEqual(buildRefused(row.code, row.message));
    expect(host.findImp('a').awake).toBeTrue();
  },
);

test('it counts no imp whose sleep it refuses among those the governor may still sleep', () => {
  const host = createStubGovernedHost({
    budgetMib: 100,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 300 }],
  });

  host.refuseSleep('a', 'BUSY');

  expect(host.getRoomLeft()).toStrictEqual({ overMib: 200, eligibleAwake: 0 });
});

test('it reclaims what idle awake guests can spare, except the one asking', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a', 'b', 'c'],
    awake: [
      { id: 'a', rssMib: 300 },
      { id: 'b', rssMib: 300 },
      { id: 'c', rssMib: 300 },
    ],
  });

  host.applyChange({ kind: 'spare', id: 'a', mib: 100 }, { release: () => {} });
  host.applyChange({ kind: 'spare', id: 'b', mib: 50 }, { release: () => {} });
  host.applyChange({ kind: 'spare', id: 'c', mib: 70 }, { release: () => {} });
  host.applyChange({ kind: 'busy', id: 'b', on: true }, { release: () => {} });

  const freed = await host.deps.tryUnplug(['a', 'b']);

  expect(freed).toBe(100);
  expect(host.findImp('a').rssMib).toBe(200);
});

test('it tells the governor of an imp that stops', () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  const released: string[] = [];

  host.applyChange(
    { kind: 'stop', id: 'a' },
    {
      release: (id) => {
        released.push(id);
      },
    },
  );

  expect(released).toStrictEqual(['a']);
  expect(host.findImp('a').awake).toBeFalse();
});

test('it moves the clock on a tick', () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['a'], awake: [] });

  host.applyChange({ kind: 'tick', durationMs: 500 }, { release: () => {} });

  expect(host.deps.now()).toBe(1_000_500);
});

test('it marks an admitted imp awake, measuring nothing, active now', () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['a'], awake: [] });

  host.markAdmitted('a');

  expect(host.findImp('a')).toStrictEqual({
    awake: true,
    rssMib: 0,
    lastActiveAt: 1_000_000,
    held: false,
    busy: false,
    failsSleep: false,
    spareMib: 0,
    dipMib: null,
    hugePagesMib: 0,
    hugetlbMib: 0,
    faultMibOnRead: 0,
    faultMibOnEveryRead: 0,
  });
});

test('it finds how far awake imps are over the budget and how many may still sleep', () => {
  const host = createStubGovernedHost({
    budgetMib: 500,
    ids: ['a', 'b', 'c'],
    awake: [
      { id: 'a', rssMib: 300 },
      { id: 'b', rssMib: 300, failsSleep: true },
      { id: 'c', rssMib: 100 },
    ],
  });

  host.applyChange({ kind: 'hold', id: 'c', on: true }, { release: () => {} });

  expect(host.getRoomLeft()).toStrictEqual({ overMib: 200, eligibleAwake: 1 });
});

test('it reads what an asleep imp holds reserved from the governor usage', async () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['a'], awake: [] });

  const usage = [
    { usedMib: 0, reservedMib: 300, headroomMib: 0, priorityKeptMib: 0 },
    { usedMib: 1_000_000, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 },
  ];

  const reserved = await host.readReservation('a', {
    readUsage: () =>
      Promise.resolve(
        usage.shift() ?? { usedMib: 0, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 },
      ),
  });

  expect(reserved).toBe(300);

  expect(host.findImp('a')).toStrictEqual({
    awake: false,
    rssMib: 0,
    lastActiveAt: 0,
    held: false,
    busy: false,
    failsSleep: false,
    spareMib: 0,
    dipMib: null,
    hugePagesMib: 0,
    hugetlbMib: 0,
    faultMibOnRead: 0,
    faultMibOnEveryRead: 0,
  });
});

test('it reads no reservation for an awake imp', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  const reserved = await host.readReservation('a', {
    readUsage: () =>
      Promise.resolve({ usedMib: 0, reservedMib: 300, headroomMib: 0, priorityKeptMib: 0 }),
  });

  expect(reserved).toBe(0);
});

test('it throws for an imp it does not hold', () => {
  const host = createStubGovernedHost({ budgetMib: 1000, ids: ['a'], awake: [] });

  expect(() => host.findImp('z')).toThrowWithMessage(Error, 'no imp z');
});

test('it paces each read and sleep through the pacer', async () => {
  const host = createStubGovernedHost({
    budgetMib: 1000,
    ids: ['a'],
    awake: [{ id: 'a', rssMib: 100 }],
  });

  const paced: string[] = [];

  host.pacer.pace = () => {
    paced.push('pace');

    return Promise.resolve();
  };

  await host.deps.listAwake();
  await host.deps.tryUnplug(['a']);
  await host.trySleep('a', 'budget');

  expect(paced).toHaveLength(3);
});
