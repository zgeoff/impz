import { expect, test } from 'bun:test';
import { ImpRefSchema, NameSchema, procedure } from '@impz/api/public';
import * as z from 'zod';
import { checkProcedureTargets } from './check-procedure-targets';

function setupTest() {
  const rules = {
    refusals: [],
    answersWithin: { seconds: 25 },
    whenCallerLeaves: 'ends',
    canRepeat: true,
    onClaimedImp: 'refused',
  } as const;

  const host = procedure({ ...rules, access: { on: 'host', scope: 'read' } });
  const guest = procedure({ ...rules, access: { on: 'imp', scope: 'manage', fields: ['name'] } });

  const filtered = procedure({
    ...rules,
    access: { on: 'any', scope: 'exec', filter: 'name', audit: false },
    refusals: ['NOT_FOUND'],
  });

  const fork = procedure({
    ...rules,
    access: { on: 'imp', scope: 'manage', fields: ['source', 'name'], isCopied: true },
  });

  return { host, guest, filtered, fork };
}

test('it accepts a new imp name without widening the target to an existing reference', () => {
  const ctx = setupTest();
  const create = ctx.guest.input(z.strictObject({ name: NameSchema.optional() })).output('imp');

  expect(() => {
    checkProcedureTargets('imps.create', create);
  }).not.toThrow();

  expect(create.input.safeParse({ name: 'project/spruce' }).error?.issues).toPartiallyContain({
    path: ['name'],
  });
});

test('it recognizes both the source reference and the plain destination name in a fork', () => {
  const ctx = setupTest();
  const input = z.strictObject({ source: ImpRefSchema, name: NameSchema });
  const fork = ctx.fork.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('imps.fork', fork);
  }).not.toThrow();

  expect(fork.input.safeParse({ source: 'project/spruce', name: 'pine' }).data).toStrictEqual({
    source: 'project/spruce',
    name: 'pine',
  });
});

test('it rejects an imp array passed as a single target', () => {
  const ctx = setupTest();
  const input = z.strictObject({ name: z.array(ImpRefSchema) });
  const read = ctx.guest.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('imps.get', read);
  }).toThrow('Unreadable imp field');
});

test('it rejects an optional imp array passed as a list filter', () => {
  const ctx = setupTest();
  const names = z.array(ImpRefSchema).optional();
  const read = ctx.filtered.input(z.strictObject({ name: names })).output('imp');

  expect(() => {
    checkProcedureTargets('leases.list', read);
  }).toThrow('Unreadable imp field');
});

test('it accepts an optional reference as a list filter', () => {
  const ctx = setupTest();
  const input = z.strictObject({ name: ImpRefSchema.optional() });
  const read = ctx.filtered.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('leases.list', read);
  }).not.toThrow();
});

test('it detects a reference hidden in a record value', () => {
  const ctx = setupTest();
  const input = z.strictObject({ targets: z.record(z.string(), ImpRefSchema) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read);
  }).toThrow('Hidden imp');
});

test('it detects a reference in a tuple', () => {
  const ctx = setupTest();
  const input = z.strictObject({ targets: z.tuple([z.number(), ImpRefSchema]) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read);
  }).toThrow('Hidden imp');
});

test('it detects a reference behind a lazy schema', () => {
  const ctx = setupTest();
  const input = z.strictObject({ target: z.lazy(() => ImpRefSchema) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read);
  }).toThrow('Hidden imp');
});

test('it detects the target on the output side of a pipe', () => {
  const ctx = setupTest();
  const input = z.strictObject({ target: z.string().pipe(ImpRefSchema) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read);
  }).toThrow('Hidden imp');
});

test('it detects a lenient object in a record value', () => {
  const ctx = setupTest();
  const loose = z.object({ port: z.number() });
  const input = z.strictObject({ targets: z.record(z.string(), loose) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read);
  }).toThrow('Lenient input');
});

test('it refuses an opaque input transform that turns a name into an array', () => {
  const ctx = setupTest();
  const base = z.strictObject({ name: ImpRefSchema });
  const changed = base.transform((input) => ({ name: [input.name] }));
  const read = ctx.guest.input(changed).output('imp');

  expect(() => {
    checkProcedureTargets('imps.get', read);
  }).toThrow('Opaque target transform');
});

test('it keeps a whole-input refinement that leaves the name intact', () => {
  const ctx = setupTest();
  const base = z.strictObject({ name: ImpRefSchema });
  const constrained = base.refine((input) => input.name !== 'reserved');
  const read = ctx.guest.input(constrained).output('imp');

  expect(() => {
    checkProcedureTargets('imps.get', read);
  }).not.toThrow();

  expect(read.input.safeParse({ name: 'reserved' }).error?.issues).toPartiallyContain({ path: [] });
});
