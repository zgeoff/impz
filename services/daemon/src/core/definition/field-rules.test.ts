import { expectTypeOf, test } from 'bun:test';
import type { Definition } from '../write-imp/imp';
import type { FIELD_RULES, FieldRules, Given } from './field-rules';

test("it doesn't compile when an imp field has no rule for a path", () => {
  type WithoutPort = Omit<typeof FIELD_RULES, 'httpPort'>;

  type MissingTwin = WithoutPort & { httpPort: Omit<typeof FIELD_RULES.httpPort, 'twin'> };

  type WrongValue = WithoutPort & {
    httpPort: { new: 'ask'; twin: { set: false }; same: 'carry'; kept: 'carry' };
  };

  type CarriedNew = WithoutPort & { httpPort: Record<'new' | 'twin' | 'kept' | 'same', 'carry'> };

  expectTypeOf<typeof FIELD_RULES>().toExtend<FieldRules>();
  expectTypeOf<WithoutPort>().not.toExtend<FieldRules>();
  expectTypeOf<MissingTwin>().not.toExtend<FieldRules>();
  expectTypeOf<WrongValue>().not.toExtend<FieldRules>();
  expectTypeOf<CarriedNew>().not.toExtend<FieldRules>();
});

test('it assigns exactly the fields each caller must supply', () => {
  expectTypeOf<Given<'new'>>().toEqualTypeOf<Omit<Definition, 'coldBoots'>>();

  expectTypeOf<Given<'twin'>>().toEqualTypeOf<
    Pick<Definition, 'name' | 'project' | 'labels' | 'owner'>
  >();

  expectTypeOf<Given<'kept'>>().toEqualTypeOf<Pick<Definition, 'name' | 'needsNewIdentity'>>();
  expectTypeOf<Given<'same'>>().toBeNever();
  expectTypeOf<Given<'twin' | 'kept'>>().toEqualTypeOf<Given<'twin'> | Given<'kept'>>();
});
