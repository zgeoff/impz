import { expect, test } from 'bun:test';
import { oc } from '@orpc/contract';
import * as z from 'zod';
import { procedure } from '../public/procedure';
import { bindProcedure } from './bind-procedure';
import { collectProcedureAccess } from './collect-procedure-access';
import { impContract } from './imp-contract';

test('it finds an access rule on every procedure of the contract', () => {
  const entries = collectProcedureAccess(impContract);

  expect(entries.filter((entry) => entry.access === null)).toStrictEqual([]);
});

test('it reports a procedure with no access metadata as having no rule', () => {
  const list = procedure({
    access: { scope: 'read', on: 'any' },
    refusals: [],
    answersWithin: null,
    whenCallerLeaves: 'goes on',
    canRepeat: true,
    onClaimedImp: 'names no imp',
  })
    .input(z.strictObject({}))
    .output(z.array(z.string()));

  const contract = {
    notes: {
      list: bindProcedure(list, list.output, {}),
      archive: oc.input(z.object({ name: z.string() })).output(z.string()),
    },
  };

  expect(collectProcedureAccess(contract)).toStrictEqual([
    { path: 'notes.list', access: { scope: 'read', on: 'any' } },
    { path: 'notes.archive', access: null },
  ]);
});

test('it reads the login and the logout, and no other call, as needing no caller', () => {
  const open = collectProcedureAccess(impContract).filter((entry) => entry.access?.on === 'none');

  expect(open).toStrictEqual([
    { path: 'auth.login', access: { on: 'none' } },
    { path: 'auth.logout', access: { on: 'none' } },
  ]);
});

test('it reads the rule of a procedure that names its own fields', () => {
  const contract = { imps: { fork: impContract.imps.fork } };

  expect(collectProcedureAccess(contract)).toStrictEqual([
    {
      path: 'imps.fork',
      access: { scope: 'manage', on: 'imp', fields: ['source', 'name'], isCopied: true },
    },
  ]);
});
