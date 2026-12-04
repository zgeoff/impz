import { expect, test } from 'bun:test';
import { pickNewestMemoryPath } from './read-sleep-memory-path';

test('#pickNewestMemoryPath returns the first line of a newest-first listing', () => {
  const listing = '/var/lib/imp/artifacts/a-2/mem\n/var/lib/imp/artifacts/a-1/mem\n';

  expect(pickNewestMemoryPath(listing)).toBe('/var/lib/imp/artifacts/a-2/mem');
});

test('#pickNewestMemoryPath throws when the listing is empty', () => {
  expect(() => pickNewestMemoryPath('')).toThrow('no sleep memory file found');
});
