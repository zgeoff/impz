import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { buildSshTarget } from './build-ssh-target';

test('#buildSshTarget names the caller of a login that has a principal', () => {
  const imp = buildMockImpRecord({ name: 'box' });
  const caller = buildMockPrincipal();

  expect(buildSshTarget(imp, caller)).toStrictEqual({ kind: 'resolved', imp, caller });
});

test('#buildSshTarget names no caller for a login with no principal', () => {
  const imp = buildMockImpRecord({ name: 'box' });

  expect(buildSshTarget(imp, undefined)).toStrictEqual({ kind: 'resolved', imp });
});
