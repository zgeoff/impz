import { expect, test } from 'bun:test';
import { toSleepMemoryPath } from './read-sleep-memory-path';

test('#toSleepMemoryPath names the mem part of the artifact under the sleep tag', () => {
  expect(toSleepMemoryPath('dev', 'sl-0193')).toBe('/var/lib/imp/artifacts/sl-0193/mem');
});

test('#toSleepMemoryPath throws when the imp has no sleep memory', () => {
  expect(() => toSleepMemoryPath('dev', '')).toThrow('dev has no sleep memory');
});
