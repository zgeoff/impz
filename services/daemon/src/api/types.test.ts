import { expectTypeOf, test } from 'bun:test';
import type { Imp } from '@impz/api';
import { procedure } from '@impz/api/public';
import type { ProcedureAccess } from '@impz/api/public';
import * as z from 'zod';
import type { Refused } from '../core/tables/refused';
import type { Call, Changed, GrantCall, Handlers, HostCall, ImageCall, OpenCall } from './types';

function setupTest() {
  const rules = {
    answersWithin: { seconds: 3 },
    whenCallerLeaves: 'goes on',
    canRepeat: false,
    onClaimedImp: 'answers',
    refusals: [],
  } as const;

  const leaf = <const Access extends ProcedureAccess>(access: Access) =>
    procedure({ ...rules, access })
      .input(z.strictObject({ count: z.string().transform(Number) }))
      .output('imp');

  return {
    procedures: {
      shared: {
        find: leaf({ on: 'imp', scope: 'read', fields: ['name'] }),
        grant: leaf({ on: 'grant', scope: 'manage', fields: ['name'], secretField: 'key' }),
        add: leaf({ on: 'image', scope: 'manage' }),
        show: leaf({ on: 'host', scope: 'read' }),
        enter: leaf({ on: 'none' }),
      },
    },
  };
}

test('it binds the parsed input, the access rule and the joined imp answer to each leaf', () => {
  type Tree = Record<'fruit', ReturnType<typeof setupTest>>;

  type Branch = Handlers<'fruit', Tree>['shared'];

  expectTypeOf<Parameters<Branch['find']>>().toEqualTypeOf<[{ count: number }, Call]>();
  expectTypeOf<ReturnType<Branch['find']>>().toEqualTypeOf<Promise<Imp | Refused>>();
  expectTypeOf<Parameters<Branch['grant']>[1]>().toEqualTypeOf<GrantCall>();
  expectTypeOf<Parameters<Branch['add']>[1]>().toEqualTypeOf<ImageCall>();
  expectTypeOf<Parameters<Branch['show']>[1]>().toEqualTypeOf<HostCall>();
  expectTypeOf<Parameters<Branch['enter']>[1]>().toEqualTypeOf<OpenCall>();
});

test('it preserves the type of the projected operation result', () => {
  const ended = Promise.resolve(3);

  const project = (call: Call) =>
    call.answer({ operationID: null, ended }, (value) =>
      Promise.resolve({ label: String(value) } as const),
    );

  type Show = ReturnType<typeof project>;

  expectTypeOf<Show>().toEqualTypeOf<Promise<Changed<{ readonly label: string }> | Refused>>();
});
