import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { buildStubHostResources } from '../../test-utils/vm/build-stub-host-resources';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { readVmInventory } from './read-vm-inventory';

function setupTest() {
  const imp = buildMockImpRecord({
    id: 'elm',
    vmId: 'current',
    memoryMib: 512,
    maxMemoryMib: 1024,
  });

  const vm = { vmID: 'current', impID: imp.id };
  const measured = { ramMib: 300, hugetlbMib: 64 };

  const deps: Parameters<typeof readVmInventory>[0] = {
    host: {
      readVmRam: () => Promise.resolve(measured),
      hugePages: null,
      poolCap: {
        setMib: () => {
          throw new Error('an inventory cannot set a cap');
        },
        probeCapped: () => Promise.resolve(true),
      },
    },
    listVMs: () => Promise.resolve([vm]),
    listImps: () => Promise.resolve([imp]),
    readRemovals: () => Promise.resolve(new Map()),
    readVmStartTicks: () => null,
    probeProcessGone: () => false,
    readHolds: () => Promise.resolve(new Map()),
    readPages: () => '2M',
    readLaunch: () => Promise.resolve(undefined),
    wholePoolMib: () => 1024,
    readGuest: () => Promise.resolve({ pluggedMib: 64, requestedMib: 256 }),
  };

  return { imp, vm, deps };
}

test('it reserves the requested size above the held pages when a cap can enforce it', async () => {
  const ctx = setupTest();

  const found = await readVmInventory(ctx.deps);

  expect(found).toStrictEqual([
    { vmID: 'current', imp: ctx.imp, ramMib: 300, pages: 'huge', wholeMib: 1024, cappedMib: 768 },
  ]);
});

test('it counts both processes at their full pool size even when the imp row names only one', async () => {
  const ctx = setupTest();
  const child = { vmID: 'replacement', impID: ctx.imp.id };

  const found = await readVmInventory({
    ...ctx.deps,
    listVMs: () => Promise.resolve([ctx.vm, child]),
    readHolds: () => Promise.resolve(new Map([[child.vmID, { impID: ctx.imp.id, undo: true }]])),
  });

  expect(found).toStrictEqual([
    { vmID: 'current', imp: ctx.imp, ramMib: 300, pages: 'huge', wholeMib: 1024, cappedMib: null },
    {
      vmID: 'replacement',
      imp: ctx.imp,
      ramMib: 1024,
      isSurvivor: true,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test('it reads pages from the stored child instead of the previous boot', async () => {
  const ctx = setupTest();

  const found = await readVmInventory({
    ...ctx.deps,
    host: { ...ctx.deps.host, readVmRam: () => Promise.resolve({ ramMib: 128, hugetlbMib: 0 }) },
    listVMs: () => Promise.resolve([{ vmID: 'child', impID: ctx.imp.id }]),
    readHolds: () => Promise.resolve(new Map([['child', { impID: ctx.imp.id, undo: false }]])),
    readLaunch: () => Promise.resolve({ hugePages: 'None' }),
  });

  expect(found).toStrictEqual([{ vmID: 'child', imp: ctx.imp, ramMib: 128, pages: 'host' }]);
});

test('it charges the full region when the guest cannot report a size', async () => {
  const ctx = setupTest();

  const found = await readVmInventory({
    ...ctx.deps,
    readGuest: () => Promise.reject(new Error('VM did not answer')),
  });

  expect(found).toMatchObject([{ pages: 'huge', wholeMib: 1024, cappedMib: null }]);
});

test('it counts a failed stop at the maximum even when the process reads lower', async () => {
  const ctx = setupTest();

  const found = await readVmInventory({
    ...ctx.deps,
    listImps: () => Promise.resolve([{ ...ctx.imp, state: 'error' as const }]),
  });

  expect(found).toMatchObject([{ ramMib: 1024, pages: 'huge', wholeMib: 1024, cappedMib: null }]);
});

test('it uses the stored ordinary launch settings for a VM named in an error row', async () => {
  const ctx = setupTest();
  const imp = { ...ctx.imp, state: 'error' as const };

  const found = await readVmInventory({
    ...ctx.deps,
    listImps: () => Promise.resolve([imp]),
    readLaunch: () => Promise.resolve({ hugePages: 'None' }),
    host: { ...ctx.deps.host, readVmRam: () => Promise.resolve({ ramMib: 300, hugetlbMib: 0 }) },
  });

  expect(found).toStrictEqual([
    { vmID: ctx.vm.vmID, imp, ramMib: 1024, isSurvivor: true, pages: 'host' },
  ]);
});

test('it counts an unrecorded survivor of a parked undo at its maximum', async () => {
  const ctx = setupTest();
  const vm = { vmID: 'process:elm:70:31', impID: null, socketImpID: ctx.imp.id };

  const found = await readVmInventory({
    ...ctx.deps,
    listVMs: () => Promise.resolve([vm]),
    readHolds: () => Promise.resolve(new Map([[ctx.vm.vmID, { impID: ctx.imp.id, undo: true }]])),
  });

  expect(found).toStrictEqual([
    {
      vmID: vm.vmID,
      imp: ctx.imp,
      ramMib: 1024,
      isSurvivor: true,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test('it counts a failed stop at the maximum when its process has a temporary ID', async () => {
  const ctx = setupTest();
  const error = { ...ctx.imp, state: 'error' as const };
  const vm = { vmID: 'process:elm:70:31', impID: null, socketImpID: ctx.imp.id };

  const found = await readVmInventory({
    ...ctx.deps,
    listVMs: () => Promise.resolve([vm]),
    listImps: () => Promise.resolve([error]),
  });

  expect(found).toStrictEqual([
    {
      vmID: vm.vmID,
      imp: error,
      ramMib: 1024,
      isSurvivor: true,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test('it measures unowned VMs and uses a known region bound where the mapped pool is unreadable', async () => {
  const ctx = setupTest();

  const found = await readVmInventory({
    ...ctx.deps,
    listVMs: () =>
      Promise.resolve([
        { vmID: 'template', impID: null },
        { vmID: 'orphan', impID: ctx.imp.id },
      ]),
  });

  expect(found).toStrictEqual([
    { vmID: 'template', imp: null, ramMib: 300, pages: 'huge', wholeMib: 64, cappedMib: null },
    {
      vmID: 'orphan',
      imp: null,
      socketImpID: ctx.imp.id,
      ramMib: 300,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test('it leaves out an unowned VM that exits before its pool pages are read', async () => {
  const ctx = setupTest();

  const found = await readVmInventory({
    ...ctx.deps,
    host: {
      ...ctx.deps.host,
      hugePages: buildStubHostResources({
        hugePages: {
          readPool: () => ({ totalMib: 768, freeMib: 256 }),
          readHugetlbMib: () => Promise.resolve(null),
          readMappedMib: () => Promise.resolve(null),
        },
      }).hugePages,
    },
    listVMs: () => Promise.resolve([{ vmID: 'template', impID: null }]),
    probeProcessGone: (vmID) => vmID === 'template',
  });

  expect(found).toStrictEqual([]);
});

test('it rejects an unmeasurable VM with no known bounds instead of claiming spare memory', async () => {
  const ctx = setupTest();

  await expect(
    readVmInventory({
      ...ctx.deps,
      host: { ...ctx.deps.host, readVmRam: () => Promise.resolve(null) },
      listVMs: () => Promise.resolve([{ vmID: 'unknown', impID: null }]),
    }),
  ).rejects.toThrow('Cannot measure VM unknown');
});

test('it charges each VM of a removal once, even when a process could not be read', async () => {
  const ctx = setupTest();

  const held = ['current', 'second'].map((id) => ({
    handle: buildFirecrackerHandle(id),
    hugePages: '2M',
    process: null,
    temporaryID: null,
  }));

  const found = await readVmInventory({
    ...ctx.deps,
    readRemovals: () => Promise.resolve(new Map([[ctx.imp.id, held]])),
    host: { ...ctx.deps.host, readVmRam: () => Promise.resolve(null) },
  });

  expect(found).toMatchObject([
    { vmID: 'current', ramMib: 1024 },
    { vmID: 'second', ramMib: 1024 },
  ]);
});

test('it charges the full pool region for a readable removal survivor with a verifiable cap', async () => {
  const ctx = setupTest();

  const guest = {
    handle: buildFirecrackerHandle('current'),
    hugePages: '2M',
    process: { pid: 70, startTicks: 31 },
    temporaryID: null,
    isSurvivor: true,
  };

  const found = await readVmInventory({
    ...ctx.deps,
    readRemovals: () => Promise.resolve(new Map([[ctx.imp.id, [guest]]])),
  });

  expect(found).toStrictEqual([
    {
      vmID: 'current',
      imp: ctx.imp,
      ramMib: 1024,
      isSurvivor: true,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test('it respects a completed removal stop even while the row says running', async () => {
  const ctx = setupTest();

  const found = await readVmInventory({
    ...ctx.deps,
    listVMs: () => Promise.resolve([]),
    readRemovals: () => Promise.resolve(new Map([[ctx.imp.id, []]])),
  });

  expect(found).toBeEmpty();
});

test('it charges one maximum when a known removal alias cannot be measured', async () => {
  const ctx = setupTest();
  const vm = { vmID: 'process:elm:70:31', impID: null, socketImpID: ctx.imp.id };

  const guest = {
    handle: buildFirecrackerHandle('current'),
    hugePages: '2M',
    process: { pid: 70, startTicks: 31 },
    temporaryID: vm.vmID,
  };

  const found = await readVmInventory({
    ...ctx.deps,
    listVMs: () => Promise.resolve([vm]),
    readRemovals: () => Promise.resolve(new Map([[ctx.imp.id, [guest]]])),
    host: { ...ctx.deps.host, readVmRam: () => Promise.resolve(null) },
  });

  expect(found).toStrictEqual([
    { vmID: vm.vmID, imp: ctx.imp, ramMib: 1024, pages: 'huge', wholeMib: 1024, cappedMib: null },
  ]);
});

test.each([
  { saved: ['current'], sighting: { ramMib: 300, hugetlbMib: 64 }, expectedRamMib: 300 },
  { saved: ['current', 'earlier'], sighting: { ramMib: 300, hugetlbMib: 64 }, expectedRamMib: 300 },
  { saved: ['current', 'earlier'], sighting: null, expectedRamMib: 1024 },
])(
  'it charges the observed removal process once when saved IDs $saved cannot be measured',
  async (row) => {
    const ctx = setupTest();
    const vm = { vmID: 'process:elm:70:31', impID: null, socketImpID: ctx.imp.id };

    const guests = row.saved.map((id) => ({
      handle: buildFirecrackerHandle(id),
      hugePages: '2M',
      process: null,
      temporaryID: null,
    }));

    const measured = new Map([[vm.vmID, row.sighting]]);

    const found = await readVmInventory({
      ...ctx.deps,
      listVMs: () => Promise.resolve([vm]),
      readRemovals: () => Promise.resolve(new Map([[ctx.imp.id, guests]])),
      host: {
        ...ctx.deps.host,
        readVmRam: (handle) => Promise.resolve(measured.get(handle.vmId) ?? null),
      },
    });

    expect(found).toStrictEqual([
      {
        vmID: vm.vmID,
        imp: ctx.imp,
        ramMib: row.expectedRamMib,
        pages: 'huge',
        wholeMib: 1024,
        cappedMib: null,
      },
    ]);
  },
);

test('it keeps the full pool region for each process sharing an imp socket', async () => {
  const ctx = setupTest();
  const stray = { vmID: 'process:elm:71:9', impID: null, socketImpID: ctx.imp.id };

  const found = await readVmInventory({
    ...ctx.deps,
    listVMs: () => Promise.resolve([ctx.vm, stray]),
  });

  expect(found).toStrictEqual([
    { vmID: 'current', imp: ctx.imp, ramMib: 300, pages: 'huge', wholeMib: 1024, cappedMib: null },
    {
      vmID: stray.vmID,
      imp: null,
      socketImpID: ctx.imp.id,
      ramMib: 300,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test.each([null, { ramMib: 300, hugetlbMib: 0 }])(
  'it reserves the full pool region when the page type is unreadable and RAM reads %j',
  async (measured) => {
    const ctx = setupTest();

    const identities = new Map<string, string>();

    const found = await readVmInventory({
      ...ctx.deps,
      readPages: (id) => identities.get(id),
      host: { ...ctx.deps.host, readVmRam: () => Promise.resolve(measured) },
    });

    expect(found).toStrictEqual([
      {
        vmID: 'current',
        imp: ctx.imp,
        ramMib: measured?.ramMib ?? 1024,
        pages: 'huge',
        wholeMib: 1024,
        cappedMib: null,
      },
    ]);
  },
);
