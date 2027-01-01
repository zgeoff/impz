import { expect, test } from 'bun:test';
import { buildLimitRefusal } from './build-limit-refusal';

test.each([
  ['bytes', 3 * 1024 ** 2, 'over 3 MiB (IMP_BUILD_IMAGE_MAX_MIB)'],
  ['files', 2, 'over 2 files (IMP_BUILD_IMAGE_MAX_FILES)'],
] as const)('it names the limit on %s and its setting', (limit, max, over) => {
  expect(buildLimitRefusal(limit, max)).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message: `the built image's filesystem is ${over}`,
  });
});
