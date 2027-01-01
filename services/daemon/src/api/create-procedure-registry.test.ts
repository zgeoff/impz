import { expect, test } from 'bun:test';
import { procedure } from '@impz/api/public';
import * as z from 'zod';
import { createProcedureRegistry } from './create-procedure-registry';
import type { RegisteredPart } from './registered-part';
import type { ApiPart } from './types';

function setupTest() {
  const read = procedure({
    access: { on: 'host', scope: 'read' },
    answersWithin: { seconds: 5 },
    whenCallerLeaves: 'ends',
    canRepeat: true,
    onClaimedImp: 'names no imp',
    refusals: [],
  })
    .input(z.strictObject({}))
    .output(z.string());

  const declarations = {
    orchard: {
      procedures: { items: { list: read } },
      hookCodes: { stop: ['OCCUPIED'] },
      claimCodes: ['GROWING'],
      errors: {
        OCCUPIED: { tailor: true, status: 409, message: 'Busy' },
        GROWING: { status: 409, message: 'Growing' },
      },
      impFields: { size: z.number().optional() },
    },
    sheds: { procedures: { items: { get: read }, tools: { list: read } } },
  } as const;

  const owners = { 'items.list': 'orchard', 'items.get': 'sheds', 'tools.list': 'sheds' };

  const orchard = {
    name: 'orchard',
    procedures: { items: { list: () => Promise.resolve('plums') } },
    hookCodes: { stop: ['OCCUPIED'] },
    claimCodes: ['GROWING'],
    refusals: { OCCUPIED: (refusal) => Promise.resolve(refusal) },
    impFields: { names: ['size'], read: () => Promise.resolve(new Map()) },
  } satisfies RegisteredPart<typeof declarations>;

  const sheds = {
    name: 'sheds',
    procedures: {
      items: { get: () => Promise.resolve('shed') },
      tools: { list: () => Promise.resolve('tools') },
    },
  } satisfies RegisteredPart<typeof declarations>;

  const register = (parts: readonly ApiPart[]) =>
    createProcedureRegistry(declarations, parts, owners, 'all');

  return { orchard, sheds, register, declarations, owners };
}

test('it pairs each full path with its declaring owner before merging the group', () => {
  const ctx = setupTest();
  const registry = ctx.register([ctx.sheds, ctx.orchard]);

  expect(registry.procedures.map((item) => [item.path, item.handle])).toStrictEqual([
    ['items.get', ctx.sheds.procedures.items.get],
    ['tools.list', ctx.sheds.procedures.tools.list],
    ['items.list', ctx.orchard.procedures.items.list],
  ]);
});

test('it selects only the owners served by the inner router', () => {
  const ctx = setupTest();
  const registry = createProcedureRegistry(ctx.declarations, [ctx.orchard], ctx.owners, 'inner');

  expect(registry.procedures.map((item) => item.path)).toStrictEqual(['items.list']);
});

test('it accepts an empty core without any declarations', () => {
  const ctx = setupTest();

  expect(
    createProcedureRegistry(ctx.declarations, [], ctx.owners, 'inner').procedures,
  ).toStrictEqual([]);
});

test('it asks for no answer to a hook refusal of a part that is absent', () => {
  const ctx = setupTest();
  const registry = createProcedureRegistry(ctx.declarations, [ctx.sheds], ctx.owners, 'inner');

  expect([...registry.tailored]).toStrictEqual([]);
});

test('it asks for an answer to a hook refusal of a part that is present', () => {
  const ctx = setupTest();
  const registry = createProcedureRegistry(ctx.declarations, [ctx.orchard], ctx.owners, 'inner');

  expect([...registry.tailored]).toStrictEqual(['OCCUPIED']);
});

test('it rejects a duplicate before merging a later registration', () => {
  const ctx = setupTest();

  expect(() => ctx.register([ctx.orchard, ctx.sheds, ctx.sheds])).toThrow('Duplicate part: sheds');
});

test('it fails the full daemon when a declared part has no factory', () => {
  const ctx = setupTest();

  expect(() => ctx.register([ctx.sheds])).toThrow('part missing: orchard');
});

test('it rejects a handler registered on the wrong owner', () => {
  const ctx = setupTest();

  expect(() =>
    ctx.register([{ ...ctx.sheds, procedures: ctx.orchard.procedures }, ctx.orchard]),
  ).toThrow(/sheds.*list|sheds.*tools/u);
});

test('it rejects two owners that have each other’s handlers', () => {
  const ctx = setupTest();

  expect(() =>
    ctx.register([
      { ...ctx.sheds, procedures: ctx.orchard.procedures },
      { ...ctx.orchard, procedures: ctx.sheds.procedures },
    ]),
  ).toThrow(/sheds.*list|sheds.*tools/u);
});

test('it rejects an incorrect generated owner record', () => {
  const ctx = setupTest();

  expect(() =>
    createProcedureRegistry(
      ctx.declarations,
      [ctx.sheds, ctx.orchard],
      { ...ctx.owners, 'items.list': 'sheds' },
      'all',
    ),
  ).toThrow('orchard does not own items.list');
});

test.each([
  { title: 'missing leaf', patch: { procedures: { items: {} } }, reason: /orchard.*items.*list/u },
  {
    title: 'additional leaf',
    patch: { procedures: { items: { list: () => null, add: () => null } } },
    reason: /orchard.*items.*add/u,
  },
  {
    title: 'branch instead of handler',
    patch: { procedures: { items: { list: {} } } },
    reason: /orchard.*items.list/u,
  },
  {
    title: 'handler instead of branch',
    patch: { procedures: { items: () => null } },
    reason: /orchard.*items/u,
  },
  { title: 'absent refusal', patch: { refusals: {} }, reason: /orchard.*OCCUPIED/u },
  {
    title: 'misplaced refusal',
    patch: {
      refusals: {
        GROWING: () =>
          Promise.resolve({ kind: 'refused' as const, code: 'GROWING', message: 'Growing' }),
      },
    },
    reason: /orchard.*GROWING/u,
  },
  { title: 'missing hook', patch: { hookCodes: {} }, reason: /orchard.*stop/u },
  {
    title: 'surplus hook',
    patch: { hookCodes: { stop: ['OCCUPIED'], restart: ['OCCUPIED'] } },
    reason: /orchard.*restart/u,
  },
  { title: 'missing claim', patch: { claimCodes: [] }, reason: /orchard.*GROWING/u },
  {
    title: 'wrong hook',
    patch: { hookCodes: { start: ['OCCUPIED'] } },
    reason: /orchard.*start.*OCCUPIED/u,
  },
  {
    title: 'missing reader',
    patch: { impFields: { names: [], read: () => Promise.resolve(new Map()) } },
    reason: /orchard.*size/u,
  },
  {
    title: 'duplicate field',
    patch: { impFields: { names: ['size', 'size'], read: () => Promise.resolve(new Map()) } },
    reason: /orchard.*size/u,
  },
])('it rejects a $title', (row) => {
  const ctx = setupTest();

  expect(() => ctx.register([{ ...ctx.orchard, ...row.patch }, ctx.sheds])).toThrow(row.reason);
});

test('it rejects a reader from a part declaring no fields', () => {
  const ctx = setupTest();
  const extra = { ...ctx.sheds, impFields: { names: [], read: () => Promise.resolve(new Map()) } };

  expect(() => ctx.register([ctx.orchard, extra])).toThrow(/sheds.*reader/u);
});

test('it names a declared field with no provider at startup', () => {
  const impFields: NonNullable<ApiPart['impFields']> = {
    names: ['ripe'],
    read: () => Promise.resolve(new Map()),
  };

  Reflect.set(impFields, 'read', 'presented');

  expect(() =>
    createProcedureRegistry(
      { fruit: { impFields: { ripe: z.boolean().optional() } } },
      [{ name: 'fruit', impFields }],
      {},
      'all',
    ),
  ).toThrow(/fruit.*missing field provider.*ripe/u);
});

test('it rejects two providers for a declared field at startup', () => {
  const impFields: NonNullable<ApiPart['impFields']> = {
    names: ['ripe'],
    read: () => Promise.resolve(new Map()),
  };

  Reflect.set(impFields, 'present', () => ({ ripe: true }));

  expect(() =>
    createProcedureRegistry(
      { fruit: { impFields: { ripe: z.boolean().optional() } } },
      [{ name: 'fruit', impFields }],
      {},
      'all',
    ),
  ).toThrow(/fruit.*multiple field providers.*ripe/u);
});
