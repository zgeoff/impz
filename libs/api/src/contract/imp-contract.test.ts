import { expect, expectTypeOf, test } from 'bun:test';
import { ProcedureContract } from '@orpc/contract';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { collectLenientInputs } from '../test-utils/collect-lenient-inputs';
import { callerContract } from './caller-contract';
import { findOnlySchema } from './find-only-schema';
import { impContract } from './imp-contract';
import { LEGACY_ERRORS } from './imp-errors';
import { sessionContract } from './session-contract';

test('it preserves the full imp error map on unmigrated procedures', () => {
  const procedures: { procedure: string; missingErrors: string[] }[] = [];

  const pending: [string, unknown][] = [
    ...Object.entries(callerContract),
    ...Object.entries(sessionContract),
  ];

  for (const [path, node] of pending) {
    if (node instanceof ProcedureContract) {
      procedures.push({
        procedure: path,
        missingErrors: Object.keys(LEGACY_ERRORS).filter(
          (code) => !(code in node['~orpc'].errorMap),
        ),
      });
    } else if (typeof node === 'object' && node !== null) {
      pending.push(
        ...Object.entries(node).map(([key, child]): [string, unknown] => [`${path}.${key}`, child]),
      );
    }
  }

  expect(procedures).not.toBeEmpty();
  expect(procedures.filter((entry) => entry.missingErrors.length > 0)).toStrictEqual([]);
});

test.each([
  ['exec.ticket', impContract.exec.ticket],
  ['files.write', impContract.files.write],
  ['files.remove', impContract.files.remove],
] as const)('it preserves the published error definitions on %s', (_path, procedure) => {
  const errorMap = procedure['~orpc'].errorMap;

  expectTypeOf<keyof typeof LEGACY_ERRORS>().toExtend<keyof typeof errorMap>();

  const legacy = Object.entries(errorMap).filter(([code]) => Object.hasOwn(LEGACY_ERRORS, code));

  expect(Object.fromEntries(legacy)).toStrictEqual(LEGACY_ERRORS);
});

test('it lets callers distinguish missing files, a live VM and a late restore cancellation', () => {
  expect(impContract.checkpoints.create['~orpc'].errorMap.VM_ALIVE).toStrictEqual({
    message: 'VM_ALIVE',
  });

  expect(impContract.moves.send['~orpc'].errorMap.VM_ALIVE).toStrictEqual({ message: 'VM_ALIVE' });

  expect(impContract.imps.resizeDisk['~orpc'].errorMap.VM_ALIVE).toStrictEqual({
    message: 'VM_ALIVE',
  });

  expect(impContract.imps.stop['~orpc'].errorMap.VM_ALIVE).toStrictEqual({ message: 'VM_ALIVE' });

  const restore = impContract.checkpoints.restore['~orpc'].errorMap;
  const cancel = impContract.operations.cancel['~orpc'].errorMap;

  expect(impContract.operations.get['~orpc'].errorMap).not.toHaveProperty('FILES_MISSING');
  expect(impContract.checkpoints.list['~orpc'].errorMap).not.toHaveProperty('TOO_LATE');

  expect([restore.FILES_MISSING, restore.VM_ALIVE, cancel.TOO_LATE]).toStrictEqual([
    { message: 'The checkpoint files are missing' },
    { message: 'VM_ALIVE' },
    { message: 'The operation can no longer be cancelled' },
  ]);
});

test('it keeps the sign-in calls beside the calls that manage who signs in', () => {
  expect(Object.keys(impContract.auth).toSorted()).toStrictEqual([
    'client',
    'grant',
    'login',
    'logout',
    'passkey',
  ]);
});

// An ssh login checks its token once, so no procedure may change a token's
// scope or imps in place.
test('it offers no token procedure beyond the known ones', () => {
  expect(Object.keys(impContract.tokens).toSorted()).toStrictEqual([
    'addKey',
    'create',
    'list',
    'remove',
    'removeKey',
    'update',
    'whoami',
  ]);
});

test('it lets a token update change only its grantable list and its image ref prefix, and check generations', () => {
  const schema = findOnlySchema(impContract.tokens.update['~orpc'].inputSchemas, 'tokens.update');

  invariant(schema instanceof z.ZodObject);

  expect(Object.keys(schema.shape)).toStrictEqual([
    'name',
    'grantable',
    'imageRefPrefix',
    'generations',
  ]);
});

test('it refuses a token update that changes nothing', () => {
  const schema = findOnlySchema(impContract.tokens.update['~orpc'].inputSchemas, 'tokens.update');

  invariant(schema instanceof z.ZodType);

  expect(schema.safeParse({ name: 'ci' }).error?.issues).toPartiallyContain({
    path: [],
    message: 'must set grantable, imageRefPrefix or both',
  });
});

test('it refuses a token update whose generations hold a __proto__ key', () => {
  const schema = findOnlySchema(impContract.tokens.update['~orpc'].inputSchemas, 'tokens.update');

  const input: unknown = JSON.parse(
    '{"name":"sample","imageRefPrefix":null,"generations":{"__proto__":"fixture"}}',
  );

  invariant(schema instanceof z.ZodType);

  expect(schema.safeParse(input).error?.issues).toPartiallyContain({
    path: ['generations'],
    message: 'a generations key may not be __proto__',
  });
});

test('it takes a token update that only clears the image ref prefix', () => {
  const schema = findOnlySchema(impContract.tokens.update['~orpc'].inputSchemas, 'tokens.update');
  const input = { name: 'ci', imageRefPrefix: null };

  invariant(schema instanceof z.ZodType);

  expect(schema.safeParse(input).data).toStrictEqual(input);
});

test('it refuses an unknown key in every object of every procedure input', () => {
  expect(collectLenientInputs(impContract)).toStrictEqual([]);
});
