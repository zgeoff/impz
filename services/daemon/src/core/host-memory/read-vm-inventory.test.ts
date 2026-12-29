import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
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
      imp: null,
      ramMib: 1024,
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

  expect(found).toStrictEqual([{ vmID: 'child', imp: null, ramMib: 128, pages: 'host' }]);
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

test('it measures templates and unowned processes without borrowing a matching imp name', async () => {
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
    { vmID: 'orphan', imp: null, ramMib: 300, pages: 'huge', wholeMib: 64, cappedMib: null },
  ]);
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

test('it respects a completed removal stop even while the row says running', async () => {
  const ctx = setupTest();

  const found = await readVmInventory({
    ...ctx.deps,
    listVMs: () => Promise.resolve([]),
    readRemovals: () => Promise.resolve(new Map([[ctx.imp.id, []]])),
  });

  expect(found).toBeEmpty();
});
