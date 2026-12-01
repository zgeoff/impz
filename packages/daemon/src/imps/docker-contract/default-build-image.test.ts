import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_BUILD_IMAGE } from './default-build-image';

test('it pins the default build image to the multi-arch imp-base index', () => {
  expect(DEFAULT_BUILD_IMAGE).toBe(
    'ghcr.io/zgeoff/imp-base:7.14.2@sha256:7d3716b185ee3f2152c1d63bfbaa89bf73a5fdb6152f55c0ad1d91f8aa7cf3c7',
  );
});

test.each(['images/examples/coder/Dockerfile', 'images/examples/hello/Dockerfile'])(
  'it pins %s to the default build image',
  async (dockerfile) => {
    const text = await readFile(join(import.meta.dir, '../../../../..', dockerfile), 'utf8');

    expect(text).toContain(`FROM ${DEFAULT_BUILD_IMAGE}\n`);
  },
);
