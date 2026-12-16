import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { benchPaths } from './bench-paths';

test('#benchPaths finds the impz launcher and the oci-fetch source', () => {
  expect([
    existsSync(benchPaths.impz),
    existsSync(join(benchPaths.repositoryRoot, 'host', 'oci-fetch')),
  ]).toStrictEqual([true, true]);
});
