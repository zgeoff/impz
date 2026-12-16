import { expect, test } from 'bun:test';
import { AccessGrantInputSchema, AccessGrantSchema } from './access-grant-schema';
import { LabelsSchema } from './labels-schema';
import { PrincipalIdSchema } from './principal-id-schema';
import { ProjectNameSchema } from './project-name-schema';
import { SelectorSchema } from './selector-schema';

test.each([
  [{ scope: 'read', on: 'all' }, true],
  [{ scope: 'exec', on: 'self' }, true],
  [{ scope: 'manage', on: { projects: ['shop', '-'], names: ['dev-*'] } }, true],
  [{ scope: 'manage', on: { owners: [{ iss: 'host:a', sub: 'token:one' }] } }, true],
  [{ scope: 'read', on: { labels: { team: 'web' } } }, true],
  [{ scope: 'admin', on: 'all' }, false],
  [{ scope: 'read', on: 'everything' }, false],
  [{ scope: 'read', on: { unknown: [] } }, false],
  [{ scope: 'read', on: { names: ['Bad Name'] } }, false],
  [{ scope: 'read' }, false],
])('#AccessGrantSchema parses %j with success %p', (value, success) => {
  expect(AccessGrantSchema.safeParse(value).success).toBe(success);
});

test.each([
  ['shop', true],
  ['a-b-c', true],
  ['ab', false],
  ['-abc', false],
  ['abc-', false],
  ['a--b', false],
  ['Shop', false],
  ['a'.repeat(31), false],
  ['a'.repeat(30), true],
])('#ProjectNameSchema parses %p with success %p', (value, success) => {
  expect(ProjectNameSchema.safeParse(value).success).toBe(success);
});

test.each([
  [{}, true],
  [{ team: 'web', 'a.b_c-d': '1' }, true],
  [{ team: '' }, false],
  [JSON.parse('{"__proto__":"blue"}'), false],
  [{ Team: 'web' }, false],
  [{ team: 'x'.repeat(64) }, false],
  [Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`k${index}`, 'v'])), true],
  [Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`k${index}`, 'v'])), false],
])('#LabelsSchema parses a set of labels with success %#', (value, success) => {
  expect(LabelsSchema.safeParse(value).success).toBe(success);
});

test('#AccessGrantSchema refuses a selector whose only label key is __proto__', () => {
  const grant: unknown = JSON.parse('{"scope":"read","on":{"labels":{"__proto__":"blue"}}}');

  expect(AccessGrantSchema.safeParse(grant).success).toBe(false);
});

test.each([
  [{ iss: 'host:a', sub: 'token:one' }, true],
  [{ iss: '', sub: 'token:one' }, false],
  [{ iss: 'host:a' }, false],
])('#PrincipalIdSchema parses %j with success %p', (value, success) => {
  expect(PrincipalIdSchema.safeParse(value).success).toBe(success);
});

test.each([
  [{}, true],
  [{ projects: ['-'] }, true],
  [{ projects: ['x'] }, false],
])('#SelectorSchema parses %j with success %p', (value, success) => {
  expect(SelectorSchema.safeParse(value).success).toBe(success);
});

test('#SelectorSchema keeps a selector of 33 names, as a tailnet rule may list', () => {
  const names = Array.from({ length: 33 }, () => 'dev');

  expect(SelectorSchema.safeParse({ names }).success).toBe(true);
});

test.each([
  ['a key of the grant', { scope: 'read', on: 'all', extra: 1 }],
  ['a key of the selector', { scope: 'read', on: { projects: ['shop'], extra: 1 } }],
  ['a key of an owner', { scope: 'read', on: { owners: [{ iss: 'a', sub: 'b', extra: 1 }] } }],
])('#AccessGrantInputSchema refuses %s that it does not define', (_name, grant) => {
  expect(AccessGrantInputSchema.safeParse(grant).success).toBe(false);
});

test('#AccessGrantSchema keeps a key of the grant that it does not define', () => {
  expect(AccessGrantSchema.safeParse({ scope: 'read', on: 'all', extra: 1 }).success).toBe(true);
});

test('#AccessGrantSchema reads a grant whose owner has a key that it does not define', () => {
  const grant = { scope: 'read', on: { owners: [{ iss: 'a', sub: 'b', extra: 1 }] } };

  expect(AccessGrantSchema.safeParse(grant).success).toBe(true);
});
