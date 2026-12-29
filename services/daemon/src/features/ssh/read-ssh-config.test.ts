import { expect, test } from 'bun:test';
import { loadConfig } from '../../config';

test('it reads the SSH gateway port', () => {
  expect(loadConfig({ IMP_SSH_PORT: '2222' }).sshPort).toBe(2222);
});

test('it turns the SSH gateway off when IMP_SSH_PORT is 0', () => {
  expect(loadConfig({ IMP_SSH_PORT: '0' }).sshPort).toBeNull();
});

test.each([
  ['false', false],
  ['true', true],
])('it reads IMP_SSH_AUTHORIZED_KEYS=%s as %p', (value, expected) => {
  expect(loadConfig({ IMP_SSH_AUTHORIZED_KEYS: value }).sshAuthorizedKeys).toBe(expected);
});
