import { expect, test } from 'bun:test';
import { isFetchableArtifactID } from './is-fetchable-artifact-id';

test.each([
  ['an ID that the artifact builder makes', 'img-0197a2b4c6d87e9f8a1b2c3d4e5f6071', true],
  ['a migrated artifact UUID', '0197a2b4-c6d8-7e9f-8a1b-2c3d4e5f6071', true],
  ['an ID that reads as a legacy image key', 'imp-example', false],
  ['an ID that reads as a legacy checkpoint key', 'imp-a/cp-1', false],
  ['an ID that reads as the staging of a create', 'new-image', false],
  ['an ID that reads as the staging of a fetch', 'fetch-abc-img-1', false],
  ['the name of the retired checkpoints folder', 'retired', false],
  ['a digest', 'sha256:abc', false],
  ['an ID with a path segment', '../escape', false],
  ['an empty ID', '', false],
])('#isFetchableArtifactID answers for %s', (_name, id, expected) => {
  expect(isFetchableArtifactID(id)).toBe(expected);
});
