import { expect, test } from 'bun:test';
import { normalizeDockerfilePath } from './normalize-dockerfile-path';

test.each([
  [undefined, 'Dockerfile'],
  ['./Dockerfile', 'Dockerfile'],
  ['sub//./web.Dockerfile', 'sub/web.Dockerfile'],
  ['a/../Dockerfile', 'Dockerfile'],
])('it writes %p as %p', (given, expected) => {
  expect(normalizeDockerfilePath(given)).toBe(expected);
});

test.each(['../Dockerfile', 'a/../../Dockerfile', '/etc/passwd', '.', 'sub/'])(
  'it refuses %p, which leaves the context or names it',
  (path) => {
    expect(normalizeDockerfilePath(path)).toStrictEqual({
      kind: 'refused',
      code: 'BAD_REQUEST',
      message: `the Dockerfile path "${path}" is not a file inside the build context`,
    });
  },
);
