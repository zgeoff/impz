import { expect, test } from 'bun:test';
import { readClientVersion } from './read-client-version.ts';

test('#readClientVersion reads the version from the packed name', () => {
  expect(readClientVersion('impz-client-8.19.0.tgz')).toBe('8.19.0');
});

test('#readClientVersion throws on another package', () => {
  expect(() => readClientVersion('impz-testing-8.19.0.tgz')).toThrow('not a packed @impz/client');
});
