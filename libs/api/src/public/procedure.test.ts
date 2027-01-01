import { expect, expectTypeOf, test } from 'bun:test';
import * as z from 'zod';
import { procedureOwners, publicParts } from '../generated/public-parts';
import type { procedure } from './procedure';

test('it has all rules on every procedure', () => {
  const ProcedureSchema = z.looseObject({ rules: z.record(z.string(), z.unknown()) });

  const rules = Object.entries(procedureOwners).map(([path, owner]) => {
    const leaf = path
      .split('.')
      .reduce<unknown>(
        (node, key) => Reflect.get(new Object(node), key),
        publicParts[owner].procedures,
      );

    return Object.keys(ProcedureSchema.parse(leaf).rules);
  });

  expect(rules).toSatisfyAll((names: readonly string[]) =>
    ['access', 'refusals', 'answersWithin', 'whenCallerLeaves', 'canRepeat', 'onClaimedImp'].every(
      (name) => names.includes(name),
    ),
  );
});

test('it takes no procedure that leaves out a rule', () => {
  type Rules = Parameters<typeof procedure>[0];

  expectTypeOf<Omit<Rules, 'access'>>().not.toExtend<Rules>();
  expectTypeOf<Omit<Rules, 'refusals'>>().not.toExtend<Rules>();
  expectTypeOf<Omit<Rules, 'answersWithin'>>().not.toExtend<Rules>();
  expectTypeOf<Omit<Rules, 'whenCallerLeaves'>>().not.toExtend<Rules>();
  expectTypeOf<Omit<Rules, 'canRepeat'>>().not.toExtend<Rules>();
  expectTypeOf<Omit<Rules, 'onClaimedImp'>>().not.toExtend<Rules>();
});
