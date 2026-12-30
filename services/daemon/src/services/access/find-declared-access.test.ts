import { expect, test } from 'bun:test';
import { callerContract } from '@impz/api';
import {
  findDeclaredAccess,
  isAuditedAccess,
  isRefusalAuditedAccess,
} from './find-declared-access';

test('#findDeclaredAccess reads the rule a procedure declares in its metadata', () => {
  expect(
    findDeclaredAccess({ access: { scope: 'exec', on: 'imp', fields: ['name'] } }),
  ).toStrictEqual({ scope: 'exec', on: 'imp', fields: ['name'] });
});

test('#findDeclaredAccess finds no rule in metadata without one', () => {
  expect(findDeclaredAccess({})).toBeNull();
});

test('#findDeclaredAccess finds no rule for a procedure that needs no caller', () => {
  expect(findDeclaredAccess({ access: { on: 'none' } })).toBeNull();
});

test('#isAuditedAccess audits a call with no access rule', () => {
  expect(isAuditedAccess(null)).toBeTrue();
});

test.each([
  ['imps.sleep', callerContract.imps.sleep, true],
  ['tokens.create', callerContract.tokens.create, true],
  ['images.addStream', callerContract.images.addStream, false],
  ['imps.list', callerContract.imps.list, false],
  ['events.stream', callerContract.events.stream, false],
  ['exec.ticket', callerContract.exec.ticket, false],
  ['audit.list', callerContract.audit.list, false],
  ['tokens.whoami', callerContract.tokens.whoami, false],
])('#isAuditedAccess answers the rule of %s', (_path, procedure, audited) => {
  expect(isAuditedAccess(findDeclaredAccess(procedure['~orpc'].meta))).toBe(audited);
});

test('#isAuditedAccess skips an exec call that explicitly suppresses auditing', () => {
  expect(isAuditedAccess({ scope: 'exec', on: 'any', filter: 'name', audit: false })).toBeFalse();
});

test('#isRefusalAuditedAccess audits no refusal of a call with no access rule', () => {
  expect(isRefusalAuditedAccess(null)).toBeFalse();
});

test.each([
  ['images.addStream', callerContract.images.addStream, true],
  ['images.buildStream', callerContract.images.buildStream, true],
  ['exec.ticket', callerContract.exec.ticket, true],
  ['imps.sleep', callerContract.imps.sleep, false],
])('#isRefusalAuditedAccess answers the rule of %s', (_path, procedure, audited) => {
  expect(isRefusalAuditedAccess(findDeclaredAccess(procedure['~orpc'].meta))).toBe(audited);
});
