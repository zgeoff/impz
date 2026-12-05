import { expect, test } from 'bun:test';
import { GuardError } from '../imp-guard';
import { createGrantGuard } from './create-grant-guard';

test('it picks a name under the prefix of a dev-* grant', () => {
  const guard = createGrantGuard([{ scope: 'manage', on: { names: ['dev-*'] } }]);

  expect(guard.pickNewName()).toMatch(/^dev-[a-z0-9]{8}$/u);
});

test('it leaves the new name to impd for an all-imps grant', () => {
  const guard = createGrantGuard([
    { scope: 'read', on: { names: ['dev-*'] } },
    { scope: 'manage', on: 'all' },
  ]);

  expect(guard.pickNewName()).toBeNull();
});

test('it picks a name under the prefix of a dev-* manage grant beside an all-imps read grant', () => {
  const guard = createGrantGuard([
    { scope: 'read', on: 'all' },
    { scope: 'manage', on: { names: ['dev-*'] } },
  ]);

  expect(guard.pickNewName()).toMatch(/^dev-[a-z0-9]{8}$/u);
});

test('it summarises the globs of its grants', () => {
  const guard = createGrantGuard([
    { scope: 'manage', on: { names: ['dev-*'] } },
    { scope: 'read', on: { names: ['box'] } },
  ]);

  expect(guard.summary).toBe('imps matching dev-*, box');
});

test('it asks for a name when a grant selects by project', () => {
  const guard = createGrantGuard([{ scope: 'manage', on: { projects: ['web'] } }]);

  expect(() => guard.pickNewName()).toThrowWithMessage(
    GuardError,
    'this caller may touch only the imps its grants reach, so give the new imp a name',
  );
});
