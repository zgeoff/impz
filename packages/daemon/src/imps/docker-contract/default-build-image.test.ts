import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_BUILD_IMAGE } from './default-build-image';

test('it pins the default build image to the multi-arch imp-base index', () => {
  expect(DEFAULT_BUILD_IMAGE).toBe(
    'ghcr.io/zgeoff/imp-base:7.15.0@sha256:8382a397b16d38a778e5889b2bf7582c06be75e1520dc8decf3955c112fdd90f',
  );
});

test.each(['images/examples/coder/Dockerfile', 'images/examples/hello/Dockerfile'])(
  'it pins %s to the default build image',
  async (dockerfile) => {
    const text = await readFile(join(import.meta.dir, '../../../../..', dockerfile), 'utf8');

    const stageImages = text
      .split('\n')
      .map((line) => /^\s*from\s+(?:--\S+\s+)*(?<image>\S+)/iu.exec(line)?.groups?.['image']);

    expect(stageImages.filter((image) => image !== undefined)).toStrictEqual([DEFAULT_BUILD_IMAGE]);
  },
);

test('it documents the default build image in the configuration guide', async () => {
  const text = await readFile(
    join(import.meta.dir, '../../../../..', 'docs/guides/configuration.md'),
    'utf8',
  );

  const row = text.split('\n').find((line) => line.startsWith('| `IMP_BUILD_IMAGE`'));

  const defaultCell = (row ?? '')
    .split('|')
    .map((cell) => cell.trim())
    .at(2);

  const [nameAndTag] = DEFAULT_BUILD_IMAGE.split('@');

  expect(defaultCell).toBe(`\`${nameAndTag}@sha256:…\``);
});
