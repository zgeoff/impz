import { expect, test } from 'bun:test';
import { buildPinnedOCIRef } from './build-pinned-oci-ref';

test.each([
  ['registry.test/team/base:1.2', 'registry.test/team/base:1.2@sha256:aa'],
  ['registry.test/team/base@sha256:bb', 'registry.test/team/base@sha256:aa'],
  ['registry.test:5000/base:1.2@sha256:bb', 'registry.test:5000/base:1.2@sha256:aa'],
] as const)('#buildPinnedOCIRef pins %p to the manifest digest', (ref, expected) => {
  expect(buildPinnedOCIRef(ref, 'sha256:aa')).toBe(expected);
});
