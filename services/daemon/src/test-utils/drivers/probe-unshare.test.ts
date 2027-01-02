import { expect, test } from 'bun:test';
import { updateEnv } from '@zgeoff/testing';
import { probeUnshare } from './probe-unshare';

test('it answers yes for a failing command when host tests are required', () => {
  updateEnv('IMP_HOST_TESTS', 'required');

  expect(probeUnshare(['false'])).toBeTrue();
});

test('it answers no for a command that fails in the namespace', () => {
  updateEnv('IMP_HOST_TESTS', undefined);

  expect(probeUnshare(['false'])).toBeFalse();
});

test('it answers no for a command that does not exist', () => {
  updateEnv('IMP_HOST_TESTS', undefined);

  expect(probeUnshare(['imp-no-such-command'])).toBeFalse();
});
