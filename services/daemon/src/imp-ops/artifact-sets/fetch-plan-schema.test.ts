import { expect, test } from 'bun:test';
import { FetchPlanSchema } from './fetch-plan-schema';

test('it reads a plan that an older impd stored with no part digests as having none', () => {
  const plan = FetchPlanSchema.parse({
    artifacts: [
      {
        id: 'sl-1',
        kind: 'sleep',
        digest: `sha256:${'a'.repeat(64)}`,
        parts: ['vmstate', 'mem'],
        meta: null,
        parentId: null,
        sizeBytes: 10,
        tags: [],
        isNew: true,
      },
    ],
  });

  expect(plan.artifacts.map((artifact) => artifact.partDigests)).toStrictEqual([null]);
});
