import { expect, test } from 'bun:test';
import { E2E_IMAGES } from './e2e-images';

test('it names every image through the mirror, by tag and by a 64-digit digest', () => {
  expect(Object.values(E2E_IMAGES)).toSatisfy((references: readonly string[]) =>
    references.every((reference) =>
      /^ghcr\.io\/zgeoff\/impz-mirror\/library\/[a-z0-9\-]+:[\w.\-]+@sha256:[a-f0-9]{64}$/v.test(
        reference,
      ),
    ),
  );
});
