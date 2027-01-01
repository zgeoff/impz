import { expect, expectTypeOf, test } from 'bun:test';
import * as z from 'zod';
import { procedureOwners, publicParts } from '../generated/public-parts';
import type { ProcedureRules } from './procedure-rules';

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
  expectTypeOf<Omit<ProcedureRules, 'access'>>().not.toExtend<ProcedureRules>();
  expectTypeOf<Omit<ProcedureRules, 'refusals'>>().not.toExtend<ProcedureRules>();
  expectTypeOf<Omit<ProcedureRules, 'answersWithin'>>().not.toExtend<ProcedureRules>();
  expectTypeOf<Omit<ProcedureRules, 'whenCallerLeaves'>>().not.toExtend<ProcedureRules>();
  expectTypeOf<Omit<ProcedureRules, 'canRepeat'>>().not.toExtend<ProcedureRules>();
  expectTypeOf<Omit<ProcedureRules, 'onClaimedImp'>>().not.toExtend<ProcedureRules>();
});
