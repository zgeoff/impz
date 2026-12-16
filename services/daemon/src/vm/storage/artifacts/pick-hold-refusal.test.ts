import { expect, test } from 'bun:test';
import { pickHoldRefusal } from './pick-hold-refusal';

test.each([
  {
    name: 'refuses an artifact that does not exist',
    artifact: undefined,
    refusal: { code: 'ARTIFACT_MISSING', artifactId: 'a' },
  },
  {
    name: 'refuses an artifact that is being removed',
    artifact: { state: 'removing' as const },
    refusal: { code: 'ARTIFACT_REMOVING', artifactId: 'a' },
  },
  {
    name: 'allows an artifact that is ready',
    artifact: { state: 'ready' as const },
    refusal: null,
  },
])('#pickHoldRefusal $name', (row) => {
  expect(pickHoldRefusal('a', row.artifact)).toStrictEqual(row.refusal);
});
