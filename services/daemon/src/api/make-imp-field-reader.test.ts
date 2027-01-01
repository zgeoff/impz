import { expect, test } from 'bun:test';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { toTagged } from '@zgeoff/std';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpID } from '../core/tables/types';
import { createImpdTables } from '../impd/create-impd-tables';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockNewImp } from '../test-utils/imps/build-mock-new-imp';
import { createImp } from '../test-utils/platform/create-imp';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { createProcedureRegistry } from './create-procedure-registry';
import { makeImpFieldReader } from './make-imp-field-reader';
import type { ApiPart } from './types';

async function setupTest() {
  const database = await createTestDatabase();

  const core = await createImpdTables(
    database.db,
    {
      withImp: () => {
        throw new Error('Unexpected turn.');
      },
      requireRunningImp: () => {
        throw new Error('Unexpected start.');
      },
      countTurnQueue: () => 0,
      tracker: { count: () => 0 },
    },
    null,
  );

  const caller = {
    principal: buildMockPrincipal(),
    ended: new AbortController().signal,
    access: {
      decideImp: () => null,
      canSee: () => true,
      isHostReader: () => true,
      isHostManager: () => true,
    },
  };

  const clock = createFakeClock();

  const createView = async (name: string, slot: number) => {
    const row = await createImp(
      database.db,
      buildMockNewImp({ name, slot, ip: `10.66.0.${String(slot + 2)}` }),
    );

    return buildMockImp({ id: row.id, name });
  };

  return { db: database.db, caller, clock, createView, readImps: core.tableCore.readViewImps };
}

test('it starts with a registered reader and returns its declared field', async () => {
  const ctx = await setupTest();
  const view = await ctx.createView('amber', 0);
  const imps = await ctx.readImps([view.id]);

  const declarations = { fruit: { impFields: { ripe: z.boolean().optional() } } };

  const parts: readonly ApiPart[] = [
    {
      name: 'fruit',
      impFields: {
        names: ['ripe'],
        read: (records) => Promise.resolve(new Map(records.map((imp) => [imp.id, { ripe: true }]))),
      },
    },
  ];

  createProcedureRegistry(declarations, parts, {}, 'all');

  const read = makeImpFieldReader(declarations, parts, ctx.clock);

  invariant(read);

  const views: unknown = await read([view], imps, ctx.caller);

  expect(views).toStrictEqual([{ ...view, ripe: true }]);
});

test('it reads a whole batch once per owner and keeps sparse fields by ID', async () => {
  const ctx = await setupTest();
  const first = await ctx.createView('amber', 0);
  const second = await ctx.createView('blue', 1);
  const imps = await ctx.readImps([first.id, second.id]);

  const batches: string[][] = [];

  const read = makeImpFieldReader(
    {
      fruit: { impFields: { ripe: z.boolean().optional() } },
      cellar: { impFields: { barrels: z.int().optional() } },
    },
    [
      {
        name: 'fruit',
        impFields: {
          names: ['ripe'],
          read: (records, caller) => {
            batches.push(records.map((record) => record.name).toSorted());

            return Promise.resolve(
              new Map(
                records
                  .filter((record) => record.id === first.id)
                  .map((record) => [
                    record.id,
                    { ripe: caller.principal.id.sub === ctx.caller.principal.id.sub },
                  ]),
              ),
            );
          },
        },
      },
      {
        name: 'cellar',
        impFields: {
          names: ['barrels'],
          read: (records) =>
            Promise.resolve(new Map(records.map((record) => [record.id, { barrels: 0 }]))),
        },
      },
    ],
    ctx.clock,
  );

  invariant(read);

  const views: unknown = await read([second, first], imps, ctx.caller);

  expect({ views, batches }).toStrictEqual({
    views: [
      { ...second, barrels: 0 },
      { ...first, ripe: true, barrels: 0 },
    ],
    batches: [['amber', 'blue']],
  });
});

test.each([
  { issue: 'an undeclared field', value: { name: 'replacement' }, foreign: false },
  { issue: 'an invalid value', value: { ripe: 'bad' }, foreign: false },
  { issue: 'an unknown ID', value: { ripe: true }, foreign: true },
])('it discards the whole share for $issue', async (example) => {
  const ctx = await setupTest();
  const first = await ctx.createView('amber', 0);
  const second = await ctx.createView('blue', 1);
  const imps = await ctx.readImps([first.id, second.id]);

  const key = example.foreign ? 'foreign' : second.id;
  const id = toTagged<ImpID>(key);

  const read = makeImpFieldReader(
    { fruit: { impFields: { ripe: z.boolean().optional() } } },
    [
      {
        name: 'fruit',
        impFields: {
          names: ['ripe'],
          read: () =>
            Promise.resolve(
              new Map<ImpID, Readonly<Record<string, string | boolean>>>([
                [toTagged<ImpID>(first.id), { ripe: true }],
                [id, example.value],
              ]),
            ),
        },
      },
    ],
    ctx.clock,
  );

  invariant(read);

  const views = await read([first, second], imps, ctx.caller);

  expect(views).toStrictEqual([
    { ...first, missing: ['fruit'] },
    { ...second, missing: ['fruit'] },
  ]);
});

test('it gives readers and callers only the IDs still visible after a claim or removal', async () => {
  const ctx = await setupTest();
  const first = await ctx.createView('amber', 0);
  const removed = await ctx.createView('blue', 1);

  const row = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'jade',
      slot: 2,
      ip: '10.66.0.4',
      moveState: 'receiving',
      moveTicketId: 'move-key',
    }),
  );

  const moving = buildMockImp({ id: row.id, name: row.name });

  const current = await ctx.readImps([first.id, moving.id]);

  const seen: string[] = [];

  const read = makeImpFieldReader(
    { fruit: { impFields: { ripe: z.boolean().optional() } } },
    [
      {
        name: 'fruit',
        impFields: {
          names: ['ripe'],
          read: (records) => {
            seen.push(...records.map((record) => record.name));

            return Promise.resolve(new Map());
          },
        },
      },
    ],
    ctx.clock,
  );

  invariant(read);

  const views = await read([first, removed, moving], current, ctx.caller);

  expect({ views, seen }).toStrictEqual({ views: [first], seen: ['amber'] });
});

test('it keeps historical imp IDs and replaces caller fields with the public event view', async () => {
  const ctx = await setupTest();

  const first = buildMockImp({ id: 'removed' });
  const second = buildMockImp({ id: 'current' });
  const batches: string[][] = [];

  const read = makeImpFieldReader(
    { fruit: { impFields: { count: z.int().optional(), buyer: z.string().optional() } } },
    [
      {
        name: 'fruit',
        impFields: {
          names: ['count', 'buyer'],
          read: () => Promise.reject(new Error('Events have no caller')),
          readEvent: (ids) => {
            batches.push([...ids]);

            return Promise.resolve(new Map(ids.map((id) => [id, { count: 1 }])));
          },
        },
      },
    ],
    ctx.clock,
  );

  invariant(read);

  const withOwner = { ...first, buyer: 'vendor' };

  const views: unknown = await read([withOwner, second], [], null);

  expect({ batches, views }).toStrictEqual({
    batches: [['removed', 'current']],
    views: [
      { ...first, count: 1 },
      { ...second, count: 1 },
    ],
  });
});

test('it omits private fields even when an event reader returns malformed data', async () => {
  const ctx = await setupTest();

  const imp = buildMockImp({ id: 'removed' });

  const read = makeImpFieldReader(
    { fruit: { impFields: { count: z.int().optional(), buyer: z.string().optional() } } },
    [
      {
        name: 'fruit',
        impFields: {
          names: ['count', 'buyer'],
          read: () => Promise.reject(new Error('Events have no caller')),
          readEvent: (ids) => Promise.resolve(new Map(ids.map((id) => [id, { count: 'one' }]))),
        },
      },
    ],
    ctx.clock,
  );

  invariant(read);

  const withOwner = { ...imp, buyer: 'vendor' };

  const views = await read([withOwner], [], null);

  expect(views).toStrictEqual([{ ...imp, missing: ['fruit'] }]);
});
