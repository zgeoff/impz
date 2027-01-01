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

  const image = procedure({ ...rules, access: { on: 'image', scope: 'manage' } });
  const create = procedure({ ...rules, access: { on: 'create', scope: 'manage' } });

  return { host, guest, filtered, fork, image, create };
}

test('it accepts a new imp name without widening the target to an existing reference', () => {
  const ctx = setupTest();
  const create = ctx.create.input(z.strictObject({ name: NameSchema.optional() })).output('imp');

  expect(() => {
    checkProcedureTargets('imps.create', create, { ImpRefSchema, NameSchema });
  }).not.toThrow();

  expect(create.input.safeParse({ name: 'project/spruce' }).error?.issues).toPartiallyContain({
    path: ['name'],
  });
});

test('it rejects a reference to an existing imp as the name of a new one', () => {
  const ctx = setupTest();
  const create = ctx.create.input(z.strictObject({ name: ImpRefSchema })).output('imp');

  expect(() => {
    checkProcedureTargets('imps.create', create, { ImpRefSchema, NameSchema });
  }).toThrow('Hidden imp');
});

test('it recognizes both the source reference and the plain destination name in a fork', () => {
  const ctx = setupTest();
  const input = z.strictObject({ source: ImpRefSchema, name: NameSchema });
  const fork = ctx.fork.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('imps.fork', fork, { ImpRefSchema, NameSchema });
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
    checkProcedureTargets('imps.get', read, { ImpRefSchema, NameSchema });
  }).toThrow('Unreadable imp field');
});

test('it rejects an optional imp array passed as a list filter', () => {
  const ctx = setupTest();
  const names = z.array(ImpRefSchema).optional();
  const read = ctx.filtered.input(z.strictObject({ name: names })).output('imp');

  expect(() => {
    checkProcedureTargets('parcels.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Unreadable imp field');
});

test('it accepts an optional reference as a list filter', () => {
  const ctx = setupTest();
  const input = z.strictObject({ name: ImpRefSchema.optional() });
  const read = ctx.filtered.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('parcels.list', read, { ImpRefSchema, NameSchema });
  }).not.toThrow();
});

test('it lets an image call name the imp that a template is made from', () => {
  const ctx = setupTest();
  const add = ctx.image.input(z.strictObject({ imp: ImpRefSchema })).output('imp');

  expect(() => {
    checkProcedureTargets('images.add', add, { ImpRefSchema, NameSchema });
  }).not.toThrow();
});

test('it detects a reference that an image call hides in another field', () => {
  const ctx = setupTest();
  const add = ctx.image.input(z.strictObject({ from: ImpRefSchema })).output('imp');

  expect(() => {
    checkProcedureTargets('images.add', add, { ImpRefSchema, NameSchema });
  }).toThrow('Hidden imp');
});

test('it detects a reference hidden in a record value', () => {
  const ctx = setupTest();
  const input = z.strictObject({ targets: z.record(z.string(), ImpRefSchema) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Hidden imp');
});

test('it detects a reference in a tuple', () => {
  const ctx = setupTest();
  const input = z.strictObject({ targets: z.tuple([z.number(), ImpRefSchema]) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Hidden imp');
});

test('it detects a reference behind a lazy schema', () => {
  const ctx = setupTest();
  const input = z.strictObject({ target: z.lazy(() => ImpRefSchema) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Hidden imp');
});

test('it detects the target on the output side of a pipe', () => {
  const ctx = setupTest();
  const input = z.strictObject({ target: z.string().pipe(ImpRefSchema) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Hidden imp');
});

test('it detects a lenient object in a record value', () => {
  const ctx = setupTest();
  const loose = z.object({ port: z.number() });
  const input = z.strictObject({ targets: z.record(z.string(), loose) });
  const read = ctx.host.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('inventory.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Lenient input');
});

test('it refuses an opaque input transform that turns a name into an array', () => {
  const ctx = setupTest();
  const base = z.strictObject({ name: ImpRefSchema });
  const changed = base.transform((input) => ({ name: [input.name] }));
  const read = ctx.guest.input(changed).output('imp');

  expect(() => {
    checkProcedureTargets('imps.get', read, { ImpRefSchema, NameSchema });
  }).toThrow('Opaque target transform');
});

test('it keeps a whole-input refinement that leaves the name intact', () => {
  const ctx = setupTest();
  const base = z.strictObject({ name: ImpRefSchema });
  const constrained = base.refine((input) => input.name !== 'reserved');
  const read = ctx.guest.input(constrained).output('imp');

  expect(() => {
    checkProcedureTargets('imps.get', read, { ImpRefSchema, NameSchema });
  }).not.toThrow();

  expect(read.input.safeParse({ name: 'reserved' }).error?.issues).toPartiallyContain({ path: [] });
});

test('it rejects a required reference as a list filter', () => {
  const ctx = setupTest();
  const input = z.strictObject({ name: ImpRefSchema });
  const read = ctx.filtered.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('jobs.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Invalid list filter');
});

test('it rejects a list filter made required after picking an optional reference', () => {
  const ctx = setupTest();
  const input = z.strictObject({ name: ImpRefSchema.optional() }).pick({ name: true }).required();
  const read = ctx.filtered.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('jobs.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Invalid list filter');
});

test('it accepts a list filter that allows omission but rejects explicit undefined', () => {
  const ctx = setupTest();
  const input = z.strictObject({ name: ImpRefSchema.exactOptional() });
  const read = ctx.filtered.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('jobs.list', read, { ImpRefSchema, NameSchema });
  }).not.toThrow();
});

test('it rejects a whole-input refinement that requires the list filter', () => {
  const ctx = setupTest();

  const input = z
    .strictObject({ name: ImpRefSchema.optional() })
    .refine((value) => value.name !== undefined);

  const read = ctx.filtered.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('jobs.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Invalid list filter');
});

test('it keeps a list refinement that accepts an omitted filter', () => {
  const ctx = setupTest();

  const input = z
    .strictObject({ name: ImpRefSchema.optional() })
    .refine((value) => value.name !== 'reserved');

  const read = ctx.filtered.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('jobs.list', read, { ImpRefSchema, NameSchema });
  }).not.toThrow();
});

test('it accepts an optional list filter alongside a required page size', () => {
  const ctx = setupTest();
  const input = z.strictObject({ name: ImpRefSchema.optional(), pageSize: z.int().positive() });
  const read = ctx.filtered.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('jobs.list', read, { ImpRefSchema, NameSchema });
  }).not.toThrow();
});

test('it rejects a required list filter alongside a required page size', () => {
  const ctx = setupTest();

  const input = z
    .strictObject({ name: ImpRefSchema.optional(), pageSize: z.int().positive() })
    .required();

  const read = ctx.filtered.input(input).output('imp');

  expect(() => {
    checkProcedureTargets('jobs.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Invalid list filter');
});

test('it rejects a whole-input refinement when a required page size prevents the omission check', () => {
  const ctx = setupTest();

  const input = z
    .strictObject({ name: ImpRefSchema.optional(), pageSize: z.int().positive() })
    .refine((value) => value.pageSize <= 100);

  const read = ctx.filtered.input(input).output('imp');

  expect(input.parse({ pageSize: 10 })).toStrictEqual({ pageSize: 10 });

  expect(() => {
    checkProcedureTargets('jobs.list', read, { ImpRefSchema, NameSchema });
  }).toThrow('Invalid list filter');
});
