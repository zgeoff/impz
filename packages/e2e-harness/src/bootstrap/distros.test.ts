import { expect, test } from 'bun:test';
import { DISTROS } from './distros';

test('it builds every distro from the mirror, pinned by digest', () => {
  expect(Object.values(DISTROS).map((distro) => distro.base)).toSatisfyAll((base: string) =>
    /^ghcr\.io\/zgeoff\/impz-mirror\/library\/[a-z]+:[\w.\-]+@sha256:[a-f0-9]{64}$/v.test(base),
  );
});
