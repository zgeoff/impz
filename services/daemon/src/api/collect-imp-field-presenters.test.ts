import { expect, expectTypeOf, test } from 'bun:test';
import { publicParts } from '@impz/api';
import type { ImpState } from '@impz/api';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { readShares } from '../platform/process/read-shares';
import { collectImpFieldPresenters } from './collect-imp-field-presenters';
import { createProcedureRegistry } from './create-procedure-registry';
import type { ApiPart } from './types';

test.each([
  {
    issue: 'an undeclared key',
    firstRestarts: 0,
    fields: { name: 'pear', inner: { up: true, restarts: 1 } },
  },
  { issue: 'an invalid value', firstRestarts: 0, fields: { inner: { up: true, restarts: -1 } } },
  {
    issue: 'an invalid value followed by an undeclared key',
    firstRestarts: -1,
    fields: { name: 'pear', inner: { up: true, restarts: 1 } },
  },
])('it discards a presenter’s entire share for $issue', async (example) => {
  const awake = {
    state: 'running',
    vmID: 'vm',
    wakeCount: 2,
    awakeMs: 9000,
    sleptAt: null,
    sleepVMID: undefined,
  } as const;

  const imps = [
    { ...awake, id: 'original' },
    { ...awake, id: 'other' },
  ];

  const parts: readonly ApiPart[] = [
    {
      name: 'guest-activity',
      impFields: {
        names: ['inner'],
        present: (imp) =>
          imp.id === 'original'
            ? { inner: { up: true, restarts: example.firstRestarts } }
            : example.fields,
      },
    },
  ];

  createProcedureRegistry(publicParts, parts, {}, 'inner');

  const presenters = collectImpFieldPresenters(publicParts, parts);

  const shares = await readShares(createFakeClock(), [
    ...presenters.map((provider) => ({
      name: provider.name,
      read: () => Promise.all(imps.map((imp) => provider.present(imp))),
    })),
    { name: 'boot', read: () => Promise.resolve([{}, { outdated: ['agent'] }]) },
  ]);

  expect(shares).toStrictEqual({
    values: [[{}, { outdated: ['agent'] }]],
    missing: ['guest-activity'],
  });
});

test('it gives a presenter the original imp and VM identity, state, wakes and awake time', async () => {
  const imp = {
    id: 'original',
    state: 'running',
    vmID: 'vm',
    wakeCount: 2,
    awakeMs: 9000,
    sleptAt: null,
    sleepVMID: undefined,
  } as const;

  const received: unknown[] = [];

  const parts: readonly ApiPart[] = [
    {
      name: 'guest-activity',
      impFields: {
        names: ['inner'],
        present: (snapshot) => {
          expectTypeOf(snapshot).toEqualTypeOf<{
            readonly id: string;
            readonly state: ImpState;
            readonly vmID: string | null;
            readonly wakeCount: number;
            readonly awakeMs: number;
            readonly sleptAt: Date | null;
            readonly sleepVMID: string | null | undefined;
          }>();

          received.push(snapshot);

          return { inner: { up: true, restarts: 1 } };
        },
      },
    },
  ];

  const [provider] = collectImpFieldPresenters(publicParts, parts);

  invariant(provider);

  const fields = await provider.present(imp);

  expect({ received, fields }).toStrictEqual({
    received: [
      {
        id: 'original',
        state: 'running',
        vmID: 'vm',
        wakeCount: 2,
        awakeMs: 9000,
        sleptAt: null,
        sleepVMID: undefined,
      },
    ],
    fields: { inner: { up: true, restarts: 1 } },
  });
});
