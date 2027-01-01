import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { benchPaths } from './bench-paths';

test('#benchPaths finds the impz launcher', () => {
  expect(existsSync(benchPaths.impz)).toBe(true);
});
