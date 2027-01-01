import { expect, test } from 'bun:test';
import { EVENT_VERSION } from '@impz/api';
import type { ImpEvent } from '@impz/api';
import { buildMockCheckpoint } from '@impz/api/test-utils/build-mock-checkpoint';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { createEventFilter } from './create-event-filter';

function setupTest() {
  // oxlint-disable-next-line id-length -- `v` is the event format's version field
  const envelope = { v: EVENT_VERSION, at: new Date(), seq: 1, logID: 'log-a' } as const;

  const added: ImpEvent = {
    ...envelope,
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({ id: '01a24e1d-26dc-7388-b044-3b6233dd11e1', name: 'pr-52' }),
  };

  const checkpoint: ImpEvent = {
    ...envelope,
    ev: 'CheckpointAdded',
    name: 'pr-52',
    impID: '01a24e1d-26dc-7388-b044-3b6233dd11e1',
    checkpoint: buildMockCheckpoint(),
  };

  const projectAdded: ImpEvent = {
    ...envelope,
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({
      id: '01a24e1d-26dc-7388-b044-3b6233dd22e2',
      name: 'pr-52',
      project: 'forge',
    }),
  };

  const projectCheckpoint: ImpEvent = {
    ...envelope,
    ev: 'CheckpointAdded',
    name: 'pr-52',
    impID: '01a24e1d-26dc-7388-b044-3b6233dd22e2',
    checkpoint: buildMockCheckpoint(),
  };

  const olderCheckpoint: ImpEvent = {
    ...envelope,
    ev: 'CheckpointAdded',
    name: 'pr-52',
    checkpoint: buildMockCheckpoint(),
  };

  const olderOtherCheckpoint: ImpEvent = {
    ...envelope,
    ev: 'CheckpointAdded',
    name: 'dev',
    checkpoint: buildMockCheckpoint(),
  };

  const projectGovernor: ImpEvent = {
    ...envelope,
    ev: 'GovernorDecision',
    decision: 'admitted',
    name: 'pr-52',
    impID: '01a24e1d-26dc-7388-b044-3b6233dd22e2',
    trigger: 'wake',
    usedMib: 1,
    budgetMib: 2,
  };

  const otherAdded: ImpEvent = {
    ...envelope,
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({ id: 'other-id', name: 'dev' }),
  };

  const removed: ImpEvent = { ...envelope, ev: 'ImpRemoved', imp: added.imp };
  const projectRemoved: ImpEvent = { ...envelope, ev: 'ImpRemoved', imp: projectAdded.imp };

  const replacementAdded: ImpEvent = {
    ...envelope,
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({ id: '01a24e1d-26dc-7388-b044-3b6233dd33e3', name: 'pr-52' }),
  };

  const replacementCheckpoint: ImpEvent = {
    ...envelope,
    ev: 'CheckpointAdded',
    name: 'pr-52',
    impID: '01a24e1d-26dc-7388-b044-3b6233dd33e3',
    checkpoint: buildMockCheckpoint(),
  };

  const projectReplacementAdded: ImpEvent = {
    ...envelope,
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({
      id: '01a24e1d-26dc-7388-b044-3b6233dd44e4',
      name: 'pr-52',
      project: 'forge',
    }),
  };

  const projectReplacementCheckpoint: ImpEvent = {
    ...envelope,
    ev: 'CheckpointAdded',
    name: 'pr-52',
    impID: '01a24e1d-26dc-7388-b044-3b6233dd44e4',
    checkpoint: buildMockCheckpoint(),
  };

  const reset: ImpEvent = { ...envelope, ev: 'Reset' };
  const position: ImpEvent = { ...envelope, ev: 'Position' };

  return {
    added,
    checkpoint,
    removed,
    replacementAdded,
    replacementCheckpoint,
    projectAdded,
    projectCheckpoint,
    projectRemoved,
    projectReplacementAdded,
    projectReplacementCheckpoint,
    olderCheckpoint,
    olderOtherCheckpoint,
    projectGovernor,
    otherAdded,
    reset,
    position,
  };
}

test.each([
  { reference: undefined, delivered: [true, true, true] },
  { reference: 'pr-52', delivered: [true, true, false] },
  { reference: 'forge/pr-52', delivered: [false, false, false] },
  { reference: '01a24e1d-26dc-7388-b044-3b6233dd11e1', delivered: [true, true, false] },
  { reference: 'Not Valid', delivered: [false, false, false] },
])('it delivers the events $delivered of a watch of $reference', (row) => {
  const ctx = setupTest();
  const filter = createEventFilter(row.reference);

  const answers = [ctx.added, ctx.checkpoint, ctx.otherAdded].map((event) =>
    filter.isDelivered(event),
  );

  expect(answers).toStrictEqual([...row.delivered]);
});

test('it holds back an event of a name until the imp events of that name give the imp ID', () => {
  const ctx = setupTest();
  const filter = createEventFilter('pr-52');

  const answers = [ctx.checkpoint, ctx.added, ctx.checkpoint].map((event) =>
    filter.isDelivered(event),
  );

  expect(answers).toStrictEqual([false, true, true]);
});

test('it follows the one imp of a project and name, and none of a namesake in another project', () => {
  const ctx = setupTest();
  const filter = createEventFilter('forge/pr-52');

  const answers = [
    ctx.added,
    ctx.projectAdded,
    ctx.checkpoint,
    ctx.projectCheckpoint,
    ctx.projectGovernor,
  ].map((event) => filter.isDelivered(event));

  expect(answers).toStrictEqual([false, true, false, true, true]);
});

test('it follows the imp with no project of a plain name, and none of a namesake in a project', () => {
  const ctx = setupTest();
  const filter = createEventFilter('pr-52');

  const answers = [ctx.projectAdded, ctx.added, ctx.projectCheckpoint, ctx.checkpoint].map(
    (event) => filter.isDelivered(event),
  );

  expect(answers).toStrictEqual([false, true, false, true]);
});

test('it follows the events of an ID by the ID, not by a name that another imp holds', () => {
  const ctx = setupTest();
  const filter = createEventFilter('01a24e1d-26dc-7388-b044-3b6233dd22e2');

  const answers = [ctx.added, ctx.projectAdded, ctx.checkpoint, ctx.projectCheckpoint].map(
    (event) => filter.isDelivered(event),
  );

  expect(answers).toStrictEqual([false, true, false, true]);
});

test.each(['forge/pr-52', '01a24e1d-26dc-7388-b044-3b6233dd22e2'])(
  'it delivers to a watch of %s the events of its imp that an older impd names by plain name alone',
  (reference) => {
    const ctx = setupTest();
    const filter = createEventFilter(reference);

    const answers = [
      ctx.olderCheckpoint,
      ctx.projectAdded,
      ctx.olderCheckpoint,
      ctx.olderOtherCheckpoint,
    ].map((event) => filter.isDelivered(event));

    expect(answers).toStrictEqual([false, true, true, false]);
  },
);

test('it delivers to a watch of a plain name the events of its imp that an older impd names by plain name alone', () => {
  const ctx = setupTest();
  const filter = createEventFilter('pr-52');

  const answers = [ctx.added, ctx.olderCheckpoint, ctx.olderOtherCheckpoint].map((event) =>
    filter.isDelivered(event),
  );

  expect(answers).toStrictEqual([true, true, false]);
});

test.each([
  {
    reference: '01a24e1d-26dc-7388-b044-3b6233dd22e2',
    events: [
      'projectAdded',
      'projectRemoved',
      'projectReplacementAdded',
      'projectReplacementCheckpoint',
      'olderCheckpoint',
      'projectCheckpoint',
    ],
    delivered: [true, true, false, false, false, true],
  },
  {
    reference: 'forge/pr-52',
    events: [
      'projectAdded',
      'projectRemoved',
      'projectCheckpoint',
      'olderCheckpoint',
      'projectReplacementAdded',
      'projectReplacementCheckpoint',
      'olderCheckpoint',
      'projectCheckpoint',
    ],
    delivered: [true, true, false, false, true, true, true, false],
  },
  {
    reference: 'pr-52',
    events: [
      'added',
      'removed',
      'checkpoint',
      'olderCheckpoint',
      'replacementAdded',
      'replacementCheckpoint',
      'olderCheckpoint',
      'checkpoint',
    ],
    delivered: [true, true, false, false, true, true, true, false],
  },
] as const)(
  'it delivers $delivered of a removal and a replacement to a watch of $reference',
  (row) => {
    const ctx = setupTest();
    const filter = createEventFilter(row.reference);
    const answers = row.events.map((key) => filter.isDelivered(ctx[key]));

    expect(answers).toStrictEqual([...row.delivered]);
  },
);

test('it drops a reset and a position from a watch of every imp', () => {
  const ctx = setupTest();
  const filter = createEventFilter(undefined);
  const answers = [ctx.reset, ctx.position].map((event) => filter.isDelivered(event));

  expect(answers).toStrictEqual([false, false]);
});

test.each([
  {
    reference: undefined,
    collected: ['plain-id', '01a24e1d-26dc-7388-b044-3b6233dd22e2', 'dev-id'],
  },
  { reference: 'pr-52', collected: ['plain-id'] },
  { reference: 'forge/pr-52', collected: ['01a24e1d-26dc-7388-b044-3b6233dd22e2'] },
  {
    reference: '01a24e1d-26dc-7388-b044-3b6233dd22e2',
    collected: ['01a24e1d-26dc-7388-b044-3b6233dd22e2'],
  },
  { reference: 'gone', collected: [] },
])('it collects the imps $collected of a snapshot for a watch of $reference', (row) => {
  const imps = [
    buildMockImp({ id: 'plain-id', name: 'pr-52' }),
    buildMockImp({
      id: '01a24e1d-26dc-7388-b044-3b6233dd22e2',
      name: 'pr-52',
      project: 'forge',
    }),
    buildMockImp({ id: 'dev-id', name: 'dev' }),
  ];

  const ids = createEventFilter(row.reference)
    .collectImps(imps)
    .map((imp) => imp.id);

  expect(ids).toStrictEqual([...row.collected]);
});

test('it delivers the events of a named imp that a snapshot holds', () => {
  const ctx = setupTest();
  const filter = createEventFilter('forge/pr-52');

  filter.collectImps([
    buildMockImp({
      id: '01a24e1d-26dc-7388-b044-3b6233dd22e2',
      name: 'pr-52',
      project: 'forge',
    }),
  ]);

  const answers = [ctx.projectCheckpoint, ctx.checkpoint].map((event) => filter.isDelivered(event));

  expect(answers).toStrictEqual([true, false]);
});

test('it follows the imp that took the name over the one that moved away, in a later snapshot', () => {
  const ctx = setupTest();
  const filter = createEventFilter('forge/pr-52');
  const plain = { name: 'pr-52', project: 'forge' };
  const original = buildMockImp({ ...plain, id: '01a24e1d-26dc-7388-b044-3b6233dd22e2' });
  const moved = { ...original, project: 'lab' };
  const replacement = buildMockImp({ ...plain, id: '01a24e1d-26dc-7388-b044-3b6233dd44e4' });

  filter.collectImps([original]);

  const collected = filter.collectImps([replacement, moved]);

  const answers = [ctx.projectReplacementCheckpoint, ctx.projectCheckpoint].map((event) =>
    filter.isDelivered(event),
  );

  expect({ collected, answers }).toStrictEqual({
    collected: [replacement],
    answers: [true, false],
  });
});

test('it still follows an imp that moved away, in a later snapshot where no imp has the name', () => {
  const ctx = setupTest();
  const filter = createEventFilter('forge/pr-52');

  const original = buildMockImp({
    id: '01a24e1d-26dc-7388-b044-3b6233dd22e2',
    name: 'pr-52',
    project: 'forge',
  });

  const moved = { ...original, project: 'lab' };

  filter.collectImps([original]);

  const collected = filter.collectImps([moved]);
  const isDelivered = filter.isDelivered(ctx.projectCheckpoint);

  expect({ collected, isDelivered }).toStrictEqual({ collected: [moved], isDelivered: true });
});

test('it drops the events of an imp that a later snapshot no longer holds', () => {
  const ctx = setupTest();
  const filter = createEventFilter('pr-52');

  filter.isDelivered(ctx.added);
  filter.collectImps([]);

  expect(filter.isDelivered(ctx.checkpoint)).toBe(false);
});
