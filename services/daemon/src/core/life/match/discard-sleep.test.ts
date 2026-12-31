import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../../test-utils/imps/build-mock-imp-record';
import { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { FoundImpFact, ObservedImpFact } from '../../state/types';
import { createTurns } from '../../turns/create-turns';
import type { HeldRecord } from '../../turns/types';
import { discardSleep } from './discard-sleep';

function setupTest() {
  const kernel: { oopsSeenAt: number | null } = { oopsSeenAt: null };
  const facts: (FoundImpFact | ObservedImpFact)[] = [];
  const turns = createTurns(() => {});

  // discards the memory of a sleeping imp whose VM is gone; the action runs while the memory goes
  const discard = (duringDrop: () => void) => {
    const imp = buildMockImpRecord({ state: 'sleeping', vmId: null, awakeSince: null });

    const deps = {
      prepareMemoryDrop: () => {
        duringDrop();

        return Promise.resolve(async () => {});
      },
      faults: createKernelFaultReader({
        readOopsSeenAt: () => kernel.oopsSeenAt,
        readCurrentBootId: () => 'boot-1',
        readOopsOwners: () => null,
      }),
      updateState: (held: HeldRecord, fact: FoundImpFact | ObservedImpFact) => {
        facts.push(fact);

        return Promise.resolve(held);
      },
    };

    return turns.withImp(imp.id, () =>
      turns.withRecord(imp, (held) => discardSleep(deps, held, null)),
    );
  };

  return { kernel, facts, discard };
}

test('it records the kernel fault that came before the memory went', async () => {
  const ctx = setupTest();

  ctx.kernel.oopsSeenAt = 5000;

  await ctx.discard(() => {});

  expect(ctx.facts).toStrictEqual([
    {
      kind: 'stopped',
      how: 'memory-gone',
      vmID: null,
      unexpected: true,
      fault: { bootID: 'boot-1', owners: null, seenAt: 5000, vmOrder: new Map() },
    },
  ]);
});

test('it records no fault for a kernel fault that comes while the memory goes', async () => {
  const ctx = setupTest();

  await ctx.discard(() => {
    ctx.kernel.oopsSeenAt = 5000;
  });

  expect(ctx.facts).toStrictEqual([
    { kind: 'stopped', how: 'memory-gone', vmID: null, unexpected: true, fault: null },
  ]);
});
