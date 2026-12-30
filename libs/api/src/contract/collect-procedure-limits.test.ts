import { expect, test } from 'bun:test';
import { ProcedureContract, getRouterContract } from '@orpc/contract';
import * as z from 'zod';
import { callerContract } from '../generated/caller-contract';
import { publicParts } from '../generated/public-parts';
import { procedure } from '../public/procedure';
import type { ProcedureRules } from '../public/procedure-rules';
import { callerContract as legacyCallerContract } from './caller-contract';
import { collectProcedureLimits } from './collect-procedure-limits';
import { IMP_ERRORS } from './imp-errors';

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

test('it lets operations.wait hold a connection open for its fixed wait, with no caller deadline', () => {
  const limits = collectProcedureLimits(legacyCallerContract, publicParts);

  expect([limits.get('operations.wait'), limits.get('operations.get')]).toStrictEqual([
    { deadlineMs: null, liftsIdle: true },
    { deadlineMs: null, liftsIdle: false },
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

test.each(['exec.ticket', 'files.write', 'files.remove'])(
  'it keeps the builder refusal and idle limit of %s when Commands is declared',
  (path) => {
    const registered = Object.hasOwn(publicParts, 'commands');
    const call: unknown = getRouterContract(callerContract, path.split('.'));
    const limits = collectProcedureLimits(legacyCallerContract, publicParts);
    const errors: unknown = call instanceof ProcedureContract ? call['~orpc'].errorMap : {};
    const errorMap = z.object({ PRECONDITION_FAILED: z.unknown().optional() }).parse(errors);

    const expected = registered
      ? {
          refusal: IMP_ERRORS.PRECONDITION_FAILED,
          limits: { deadlineMs: null, liftsIdle: true },
        }
      : { refusal: undefined, limits: undefined };

    expect({ refusal: errorMap.PRECONDITION_FAILED, limits: limits.get(path) }).toStrictEqual(
      expected,
    );
  },
);

test('it gives audit.calls no SDK deadline and lifts the server idle limit', () => {
  const limits = collectProcedureLimits(legacyCallerContract, publicParts);

  expect(limits.get('audit.calls')).toStrictEqual({ deadlineMs: null, liftsIdle: true });
});

test.each(['addKey', 'create', 'list', 'remove', 'removeKey', 'update', 'whoami'])(
  'it keeps the ordinary connection limit and no SDK deadline for tokens.%s',
  (action) => {
    const limits = collectProcedureLimits(legacyCallerContract, publicParts);

    expect(limits.get(`tokens.${action}`)).toStrictEqual({ deadlineMs: null, liftsIdle: false });
  },
);
