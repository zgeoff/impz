import { expect, test } from 'bun:test';
import { callerContract } from '@impz/api';
import { traverseContractProcedures } from '@orpc/server';
import {
  PROCEDURE_ACCESS,
  findDeclaredAccess,
  findField,
  isAuditedProcedure,
  isRefusalAudited,
} from './procedure-access';

test('#PROCEDURE_ACCESS has a rule for every procedure a caller reaches, and no stale rule', () => {
  const paths: string[] = [];

  traverseContractProcedures({ router: callerContract, path: [] }, (procedure) => {
    paths.push(procedure.path.join('.'));
  });

  expect(Object.keys(PROCEDURE_ACCESS)).toIncludeSameMembers(paths);
});

test('#findDeclaredAccess reads the rule a procedure declares in its metadata', () => {
  expect(
    findDeclaredAccess({ access: { scope: 'exec', on: 'imp', fields: ['name'] } }),
  ).toStrictEqual({ scope: 'exec', on: 'imp', fields: ['name'] });
});

test.each([
  ['imps.someday', true],
  ['imps.sleep', true],
  ['tokens.create', true],
  ['images.addStream', false],
  ['imps.list', false],
  ['events.stream', false],
  ['exec.ticket', false],
  ['leases.list', false],
  ['tokens.whoami', false],
])('#isAuditedProcedure answers %s with %p', (procedure, audited) => {
  expect(isAuditedProcedure(procedure)).toBe(audited);
});

test.each([
  ['images.addStream', true],
  ['images.buildStream', true],
  ['exec.ticket', true],
  ['imps.sleep', false],
  ['imps.someday', false],
])('#isRefusalAudited answers %s with %p', (procedure, audited) => {
  expect(isRefusalAudited(procedure)).toBe(audited);
});

test.each([
  [{ name: 'dev-a' }, 'name', 'dev-a'],
  [{ name: 7 }, 'name', null],
  [{}, 'name', null],
  ['dev-a', 'name', null],
  [null, 'name', null],
])('#findField reads from %p the field %s as %p', (input, field, value) => {
  expect(findField(input, field)).toBe(value);
});
