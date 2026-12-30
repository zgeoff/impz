import { expect, test } from 'bun:test';
import { buildStagedArtifactId } from './build-staged-artifact-id';

test.each([
  ['sleep', 'sl-op-1'],
  ['boot-template', 'bt-op-1'],
  ['checkpoint-history', 'ch-op-1'],
] as const)('it names the artifact of a staged %s after its work', (kind, id) => {
  expect(buildStagedArtifactId(kind, 'op-1')).toBe(id);
});
