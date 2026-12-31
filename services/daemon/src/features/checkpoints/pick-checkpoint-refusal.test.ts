import { expect, test } from 'bun:test';
import { pickCheckpointRefusal } from './pick-checkpoint-refusal';

test.each([
  {
    name: 'at the count',
    disks: [10],
    limits: { maxCount: 2, maxBytes: 0 },
  },
  {
    name: 'that fills the bytes exactly',
    disks: [15, 5],
    limits: { maxCount: 0, maxBytes: 30 },
  },
  {
    name: 'past any count when both limits are off',
    disks: Array.from({ length: 500 }, () => 10),
    limits: { maxCount: 0, maxBytes: 0 },
  },
])('it takes a checkpoint $name', (row) => {
  const existing = row.disks.map((diskBytes, index) => ({
    id: `cp-${String(index)}`,
    label: null,
    diskBytes,
  }));

  const imp = { name: 'ash', project: null, diskBytes: 10 };

  expect(pickCheckpointRefusal(imp, 'clean', existing, row.limits)).toBeNull();
});

test.each([
  {
    name: 'one past the count',
    limits: { maxCount: 2, maxBytes: 0 },
    message:
      'ash has 2 of 2 checkpoints; remove one first, such as the oldest, before (cp-old), or raise IMP_CHECKPOINT_MAX_COUNT',
    data: { budget: 'count', limit: 2, used: 2, requested: 1 },
  },
  {
    name: 'one past the bytes',
    limits: { maxCount: 0, maxBytes: 30 },
    message:
      'ash uses 25 of 30 checkpoint bytes, and its disk needs 10; remove one first, such as the oldest, before (cp-old), or raise IMP_CHECKPOINT_MAX_BYTES',
    data: { budget: 'bytes', limit: 30, used: 25, requested: 10 },
  },
  {
    name: 'past both limits, by the count',
    limits: { maxCount: 2, maxBytes: 30 },
    message:
      'ash has 2 of 2 checkpoints; remove one first, such as the oldest, before (cp-old), or raise IMP_CHECKPOINT_MAX_COUNT',
    data: { budget: 'count', limit: 2, used: 2, requested: 1 },
  },
])('it refuses a checkpoint $name, and names the oldest', (row) => {
  const existing = [
    { id: 'cp-new', label: 'after', diskBytes: 20 },
    { id: 'cp-old', label: 'before', diskBytes: 5 },
  ];

  const imp = { name: 'ash', project: null, diskBytes: 10 };

  expect(pickCheckpointRefusal(imp, 'clean', existing, row.limits)).toMatchObject({
    code: 'CHECKPOINT_BUDGET_EXCEEDED',
    message: row.message,
    data: row.data,
  });
});

test('it names the oldest checkpoint by its ID when it has no label', () => {
  const imp = { name: 'ash', project: null, diskBytes: 10 };
  const existing = [{ id: 'cp-old', label: null, diskBytes: 10 }];
  const refusal = pickCheckpointRefusal(imp, undefined, existing, { maxCount: 1, maxBytes: 0 });

  expect(refusal?.message).toBe(
    'ash has 1 of 1 checkpoints; remove one first, such as the oldest, cp-old, or raise IMP_CHECKPOINT_MAX_COUNT',
  );
});

test('it offers only the setting when the disk alone passes the bytes', () => {
  const imp = { name: 'ash', project: null, diskBytes: 40 };
  const refusal = pickCheckpointRefusal(imp, undefined, [], { maxCount: 0, maxBytes: 30 });

  expect(refusal?.message).toBe(
    'ash uses 0 of 30 checkpoint bytes, and its disk needs 40; raise IMP_CHECKPOINT_MAX_BYTES',
  );
});

test.each([
  { label: 'cp-abc', message: 'a label must not start with cp-' },
  { label: 'sleep', message: 'a label must not be sleep' },
])('it refuses the label $label', (row) => {
  const imp = { name: 'ash', project: null, diskBytes: 10 };
  const refusal = pickCheckpointRefusal(imp, row.label, [], { maxCount: 0, maxBytes: 0 });

  expect(refusal).toMatchObject({ code: 'BAD_REQUEST', message: row.message });
});

test('it refuses a label that a checkpoint has with the ID of that checkpoint, even at the limit', () => {
  const imp = { name: 'ash', project: null, diskBytes: 10 };
  const existing = [{ id: 'cp-old', label: 'clean', diskBytes: 10 }];
  const refusal = pickCheckpointRefusal(imp, 'clean', existing, { maxCount: 1, maxBytes: 0 });

  expect(refusal).toMatchObject({
    code: 'CONFLICT',
    message: 'checkpoint clean already exists: it is cp-old',
    data: { kind: 'checkpoint', name: 'clean', checkpointID: 'cp-old' },
  });
});
