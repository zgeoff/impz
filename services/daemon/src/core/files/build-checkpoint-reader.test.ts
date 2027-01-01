import { expect, test } from 'bun:test';
import { parseCheckpointMeta } from './build-checkpoint-reader';

test.each([
  { origin: '01945678-1111-7000-8000-abcdef123456' },
  { wasPending: false },
  { origin: null, wasPending: false },
  { origin: 'an-imp-name', wasPending: false },
  { origin: '01945678-1111-7000-8000-abcdef123456', wasPending: 0 },
  { origin: '01945678-1111-7000-8000-abcdef123456', wasPending: 'false' },
  { origin: '01945678-1111-7000-8000-abcdef123456', wasPending: false, needsNewIdentity: true },
])('#parseCheckpointMeta leaves identity unknown for %p', (identity) => {
  const json = JSON.stringify({ diskBytes: 16_384, identity });
  const meta = parseCheckpointMeta(json);

  expect(meta).toStrictEqual({ diskBytes: 16_384 });
});
