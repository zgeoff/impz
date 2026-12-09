import { expect, test } from 'bun:test';
import { buildPeerRanges } from './build-peer-ranges';
import { requireHostUrl } from './require-host-url';

test('it returns the origin of a literal tailnet address', () => {
  expect(requireHostUrl(buildPeerRanges(null), 'http://100.64.0.7:7070')).toBe(
    'http://100.64.0.7:7070',
  );
});

test.each([
  ['credentials', 'http://user:secret@100.64.0.7:7070'],
  ['a path', 'http://100.64.0.7:7070/move'],
  ['a query', 'http://100.64.0.7:7070/?a=1'],
  ['a name', 'http://peer.example:7070'],
  ['an address off the tailnet', 'http://192.0.2.9:7070'],
  ['no http scheme', 'ftp://100.64.0.7:7070'],
])('it refuses a URL with %s', (_reason, url) => {
  expect(() => requireHostUrl(buildPeerRanges(null), url)).toThrowWithMessage(Error, /./u);
});

test('it keeps credentials out of its refusal', () => {
  expect(() =>
    requireHostUrl(buildPeerRanges(null), 'http://user:secret@100.64.0.7:7070'),
  ).toThrowWithMessage(Error, /^(?!.*secret)/su);
});

test('it refuses an address in the test range by default', () => {
  expect(() =>
    requireHostUrl(buildPeerRanges(null), 'http://10.101.44.11:7070'),
  ).toThrowWithMessage(Error, /a move goes only to a literal tailnet address/u);
});

test('it accepts an address in the test range once IMP_MOVE_TEST_CIDR opens it', () => {
  expect(requireHostUrl(buildPeerRanges('10.101.44.0/24'), 'http://10.101.44.11:7070')).toBe(
    'http://10.101.44.11:7070',
  );
});
