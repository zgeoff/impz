import { expect, test } from 'bun:test';
import * as z from 'zod';
import { procedure } from '../public/procedure';
import type { ProcedureRules } from '../public/procedure-rules';
import { collectProcedureLimits } from './collect-procedure-limits';

function setupTest() {
  return {
    access: { on: 'host', scope: 'read' },
    answersWithin: { seconds: 25 },
    refusals: [],
    whenCallerLeaves: 'ends',
    canRepeat: true,
    onClaimedImp: 'answers',
  } as const satisfies ProcedureRules;
}

test('it distinguishes caller deadlines from server idle limits by full path', () => {
  const RULES = setupTest();
  const none = z.strictObject({});
  const read = procedure(RULES).input(none).output(z.string());

  const longer = procedure({ ...RULES, answersWithin: { seconds: 26 } })
    .input(none)
    .output(z.string());

  const imp = procedure({ ...RULES, access: { on: 'imp', scope: 'read', fields: ['name'] } })
    .input(z.strictObject({ name: z.string() }))
    .output(z.string());

  const grant = procedure({
    ...RULES,
    access: { on: 'grant', scope: 'manage', fields: ['name'], secretField: 'file' },
  })
    .input(none)
    .output(z.string());

  const filtered = procedure({
    ...RULES,
    access: { on: 'any', scope: 'exec', filter: 'name', audit: false },
  })
    .input(none)
    .output(z.string());

  const hours = procedure({ ...RULES, answersWithin: { hours: 2 } })
    .input(none)
    .output(z.string());

  const timed = z.strictObject({ waitSeconds: z.number() });

  const wait = procedure(RULES)
    .input(z.union([none, timed]).optional())
    .output(z.string());

  const parts = {
    first: { procedures: { alpha: { read, imp, filtered } } },
    second: { procedures: { bravo: { read: longer, wait, grant, hours } } },
  };

  const limits = collectProcedureLimits({}, parts);

  expect([...limits]).toStrictEqual([
    ['alpha.read', { deadlineMs: 25_000, liftsIdle: false }],
    ['alpha.imp', { deadlineMs: 25_000, liftsIdle: true }],
    ['alpha.filtered', { deadlineMs: 25_000, liftsIdle: true }],
    ['bravo.read', { deadlineMs: 26_000, liftsIdle: true }],
    ['bravo.wait', { deadlineMs: 25_000, liftsIdle: true }],
    ['bravo.grant', { deadlineMs: 25_000, liftsIdle: true }],
    ['bravo.hours', { deadlineMs: 7_200_000, liftsIdle: true }],
  ]);
});

test.each([0, -1, Number.MAX_SAFE_INTEGER])(
  'it rejects an invalid %i hour timer instead of firing it immediately',
  (hours) => {
    const RULES = setupTest();

    const run = procedure({ ...RULES, answersWithin: { hours } })
      .input(z.strictObject({}))
      .output(z.string());

    expect(() => collectProcedureLimits({}, { one: { procedures: { run } } })).toThrow('deadline');
  },
);
