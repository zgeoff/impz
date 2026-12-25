import { expect, test } from 'bun:test';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { makeCheckHugePool } from './make-check-huge-pool';

// One awake guest charged 14 MiB on a 20 MiB pool, and a new guest asking for 6 MiB. Its first
// two counts differ, so the pool is read again.
test('it admits a guest that fits the pool once the counts of a guest that faulted pages in rest', async () => {
  const ctx = setupTest({ heldReads: [2, 4], freeReads: [16] });

  await expect(ctx.checkNewGuest()).resolves.toBeUndefined();
});

test('it refuses a guest that does not fit the pool once the counts of a guest that faulted pages in rest', async () => {
  const ctx = setupTest({ heldReads: [2, 4], freeReads: [14] });

  await expect(ctx.checkNewGuest()).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

// A host process outside any imp holds 2 MiB of the pool, and the guest gives back and takes again
// its 4 MiB while the pool is read the second time, which shows 4 MiB too many free.
test('it refuses a guest that does not fit the pool when a reading sees as free the pages a guest gave back and took again', async () => {
  const ctx = setupTest({ heldReads: [2, 4], freeReads: [14, 18, 14] });

  await expect(ctx.checkNewGuest()).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
});

interface ScriptedPool {
  // each read of the awake guest's count in turn, then the last one for every later read
  readonly heldReads: readonly number[];

  // each read of the free pool in turn, then the last one for every later read
  readonly freeReads: readonly number[];
}

function setupTest(scripted: Readonly<ScriptedPool>) {
  const heldReads = [...scripted.heldReads];
  const freeReads = [...scripted.freeReads];
  const pickNextHeld = (): number => (heldReads.length > 1 ? heldReads.shift() : heldReads[0]) ?? 0;
  const pickNextFree = (): number => (freeReads.length > 1 ? freeReads.shift() : freeReads[0]) ?? 0;

  const checkHugePool = makeCheckHugePool({
    listAwake: () =>
      Promise.resolve([
        { id: 'awake', handle: buildFirecrackerHandle('v_awake'), hugePagesMib: 14 },
      ]),
    hugePages: {
      readMappedMib: () => Promise.resolve(null),
      readPool: () => ({ totalMib: 20, freeMib: pickNextFree() }),
      readHugetlbMib: () => Promise.resolve(pickNextHeld()),
    },
    pendingHugePages: new Map(),
    survivors: new Map(),
    onRefused: () => {},
  });

  return {
    checkNewGuest: (): Promise<void> =>
      checkHugePool({ id: 'new', name: 'new', reserveMib: 6, memoryMib: 6 }, 6, () =>
        Promise.resolve(null),
      ),
  };
}
