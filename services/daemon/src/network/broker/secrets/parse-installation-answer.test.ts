import { expect, test } from 'bun:test';
import { parseInstallationAnswer } from './parse-installation-answer';

test('it reads the installation ID of the owner from GitHub’s answer, whatever the case of the login', () => {
  expect(
    parseInstallationAnswer(200, '{"id":4242,"account":{"login":"Octo-Org"}}', 'octo-org'),
  ).toStrictEqual({ kind: 'found', id: '4242' });
});

test('it reads a 404 as no installation on the account', () => {
  expect(parseInstallationAnswer(404, '{"message":"Not Found"}', 'octo-org')).toStrictEqual({
    kind: 'missing',
  });
});

test('it refuses an installation of another account than the owner', () => {
  expect(
    parseInstallationAnswer(200, '{"id":4242,"account":{"login":"other-org"}}', 'octo-org'),
  ).toMatchObject({
    kind: 'failed',
    status: null,
    error: 'the installation in the answer belongs to another account',
  });
});

test.each([
  ['a body that is not JSON', 'oops'],
  ['no account', '{"id":4242}'],
  ['an ID that is not a number', '{"id":"4242","account":{"login":"octo-org"}}'],
])('it fails a lookup whose answer has %s, with no status', (_name, body) => {
  expect(parseInstallationAnswer(200, body, 'octo-org')).toMatchObject({
    kind: 'failed',
    status: null,
  });
});

test.each([
  [401, 'HTTP 401 from GitHub'],
  [301, 'HTTP 301 from GitHub'],
  [500, 'HTTP 500 from GitHub'],
])('it reports GitHub’s %s on a lookup as a failure with the error %s', (status, error) => {
  expect(parseInstallationAnswer(status, '{"message":"nope"}', 'octo-org')).toStrictEqual({
    kind: 'failed',
    status,
    message: 'nope',
    error,
  });
});
