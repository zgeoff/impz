import { expect, test } from 'bun:test';
import { callerContract } from '@impz/api';
import { traverseContractProcedures } from '@orpc/server';
import { buildMockCaller } from '../../test-utils/identity/build-mock-caller';
import {
  ACCESS_POLICY,
  findDeclaredAccess,
  findField,
  findForkAuthority,
  findGrantAuthority,
  isAuditedProcedure,
  isRefusalAudited,
} from './access-policy';

test('#ACCESS_POLICY has a rule for every procedure a caller reaches, and no stale rule', () => {
  const paths: string[] = [];

  traverseContractProcedures({ router: callerContract, path: [] }, (procedure) => {
    paths.push(procedure.path.join('.'));
  });

  expect(Object.keys(ACCESS_POLICY)).toIncludeSameMembers(paths);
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
  ['imps.sleep', false],
  ['imps.someday', false],
])('#isRefusalAudited answers %s with %p', (procedure, audited) => {
  expect(isRefusalAudited(procedure)).toBe(audited);
});

test('#findGrantAuthority puts no limit on a host-wide caller', () => {
  expect(findGrantAuthority(buildMockCaller(), 'gh')).toBeNull();
});

test('#findGrantAuthority gives a caller with patterns its token and the listed generation', () => {
  const caller = buildMockCaller({
    imps: ['dev-*'],
    grantable: [{ name: 'gh', generation: 'gen-gh' }],
  });

  expect(findGrantAuthority(caller, 'gh')).toStrictEqual({
    tokenId: String(caller.tokenId),
    generation: 'gen-gh',
  });
});

test('#findGrantAuthority throws for a secret the caller’s list does not name', () => {
  const caller = buildMockCaller({ imps: ['dev-*'], grantable: [] });

  expect(() => findGrantAuthority(caller, 'gh')).toThrowWithMessage(
    Error,
    `token ${caller.name} reached a grant of gh it may not make`,
  );
});

test('#findGrantAuthority throws for a caller with patterns and no token', () => {
  const caller = buildMockCaller({
    kind: 'tailnet',
    tokenId: null,
    imps: ['dev-*'],
    grantable: [{ name: 'gh', generation: 'gen-gh' }],
  });

  expect(() => findGrantAuthority(caller, 'gh')).toThrowWithMessage(
    Error,
    `tailnet ${caller.name} reached a grant of gh it may not make`,
  );
});

test('#findForkAuthority puts no limit on a host-wide caller', () => {
  expect(findForkAuthority(buildMockCaller())).toBeNull();
});

test('#findForkAuthority gives a caller with patterns its token and its list', () => {
  const caller = buildMockCaller({
    imps: ['dev-*'],
    grantable: [{ name: 'gh', generation: 'gen-gh' }],
  });

  expect(findForkAuthority(caller)).toStrictEqual({
    tokenId: caller.tokenId,
    grantable: [{ name: 'gh', generation: 'gen-gh' }],
  });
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
