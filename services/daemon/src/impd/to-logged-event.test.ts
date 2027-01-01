import { expect, test } from 'bun:test';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { toApiCheckpoint } from '../api/to-api-checkpoint';
import { toStoredImp } from '../core/write-imp/to-stored-imp';
import { buildMockImpRecord } from '../test-utils/core/build-mock-imp-record';
import { buildMockCheckpointRecord } from '../test-utils/features/build-mock-checkpoint-record';
import { toLoggedEvent } from './to-logged-event';

function setupTest() {
  return {
    place: { seq: 4, at: new Date(1_800_000_000_000) },
    views: { readFull: () => Promise.resolve(buildMockImp()), readThen: () => buildMockImp() },
  };
}

test.each(['ImpAdded', 'ImpRemoved'] as const)(
  'it gives the imp of an %s event, and both views of it',
  (ev) => {
    const ctx = setupTest();
    const imp = buildMockImpRecord({ project: 'shop', labels: { team: 'web' } });
    const event = toLoggedEvent({ ...ctx.place, ev, imp }, ctx.views);

    expect(event).toStrictEqual({
      ...ctx.place,
      ev,
      imp: {
        id: imp.id,
        name: imp.name,
        project: 'shop',
        owner: null,
        labels: { team: 'web' },
        isHidden: false,
        readFull: expect.toBeFunction(),
        showThen: expect.toBeFunction(),
      },
    });
  },
);

test('it reads the views of the imp that the event logged', async () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord();
  const live = buildMockImp();
  const past = buildMockImp();
  const asked: unknown[] = [];

  const event = toLoggedEvent(
    { ...ctx.place, ev: 'ImpAdded', imp },
    {
      readFull: (record) => {
        asked.push(record);

        return Promise.resolve(live);
      },
      readThen: (record, atMs) => {
        asked.push([record, atMs]);

        return past;
      },
    },
  );

  const views = [await event.imp?.readFull(), event.imp?.showThen(1_800_000_000_000)];
  const logged = toStoredImp(imp);

  expect({ views, asked }).toStrictEqual({
    views: [live, past],
    asked: [logged, [logged, 1_800_000_000_000]],
  });
});

test('it gives a change with its reason, its detail and the imp before it', () => {
  const ctx = setupTest();

  const event = toLoggedEvent(
    {
      ...ctx.place,
      ev: 'ImpChanged',
      reason: 'updated',
      detail: { durationMs: 900 },
      imp: buildMockImpRecord({ project: 'shop' }),
      was: buildMockImpRecord({ project: 'lab' }),
    },
    ctx.views,
  );

  expect(event).toStrictEqual({
    ...ctx.place,
    ev: 'ImpChanged',
    reason: 'updated',
    detail: { durationMs: 900 },
    imp: expect.objectContaining({ project: 'shop' }),
    was: expect.objectContaining({ project: 'lab' }),
  });
});

test('it gives a change that logged no detail and no earlier imp with null for both', () => {
  const ctx = setupTest();

  const event = toLoggedEvent(
    { ...ctx.place, ev: 'ImpChanged', reason: 'woke', imp: buildMockImpRecord() },
    ctx.views,
  );

  expect(event).toStrictEqual({
    ...ctx.place,
    ev: 'ImpChanged',
    reason: 'woke',
    detail: null,
    imp: expect.toBeObject(),
    was: null,
  });
});

test.each([true, false])('it takes from an imp’s claim whether it is hidden: %p', (isHidden) => {
  const ctx = setupTest();

  const claim = {
    ownerMay: 'keep' as const,
    isHidden,
    refusal: { kind: 'refused' as const, code: 'BUSY', message: 'dev is moving' },
  };

  const event = toLoggedEvent(
    { ...ctx.place, ev: 'ImpAdded', imp: buildMockImpRecord({ claim }) },
    ctx.views,
  );

  expect(event.imp?.isHidden).toBe(isHidden);
});

test('it hides a builder that was logged before builders had a claim', () => {
  const ctx = setupTest();

  const event = toLoggedEvent(
    { ...ctx.place, ev: 'ImpAdded', imp: buildMockImpRecord({ kind: 'builder' }) },
    ctx.views,
  );

  expect(event.imp?.isHidden).toBe(true);
});

test('it gives a checkpoint in the API’s shape, with its imp ID', () => {
  const ctx = setupTest();
  const checkpoint = buildMockCheckpointRecord();

  const event = toLoggedEvent(
    { ...ctx.place, ev: 'CheckpointAdded', name: 'tidy-heron', checkpoint },
    ctx.views,
  );

  expect(event).toStrictEqual({
    ...ctx.place,
    ev: 'PartEvent',
    imp: null,
    body: {
      ev: 'CheckpointAdded',
      name: 'tidy-heron',
      impID: checkpoint.impId,
      checkpoint: toApiCheckpoint(checkpoint),
    },
  });
});

test('it gives a decision of the RAM governor as written, with its imp ID', () => {
  const ctx = setupTest();

  const event = toLoggedEvent(
    {
      ...ctx.place,
      ev: 'GovernorDecision',
      impId: 'imp-heron',
      decision: 'refused',
      name: 'tidy-heron',
      trigger: 'wake',
      usedMib: 3900,
      budgetMib: 4096,
      neededMib: 200,
    },
    ctx.views,
  );

  expect(event).toStrictEqual({
    ...ctx.place,
    ev: 'PartEvent',
    imp: null,
    body: {
      ev: 'GovernorDecision',
      impID: 'imp-heron',
      decision: 'refused',
      name: 'tidy-heron',
      trigger: 'wake',
      usedMib: 3900,
      budgetMib: 4096,
      neededMib: 200,
    },
  });
});

test('it gives an exec in an agent as written, and keeps its imp out of the body', () => {
  const ctx = setupTest();

  const event = toLoggedEvent(
    {
      ...ctx.place,
      ev: 'AgentExec',
      impId: 'imp-heron',
      name: 'tidy-heron',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
      imp: buildMockImpRecord({ id: 'imp-heron', name: 'tidy-heron' }),
    },
    ctx.views,
  );

  expect(event).toStrictEqual({
    ...ctx.place,
    ev: 'PartEvent',
    imp: expect.objectContaining({ id: 'imp-heron', name: 'tidy-heron' }),
    body: {
      ev: 'AgentExec',
      impID: 'imp-heron',
      name: 'tidy-heron',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
    },
  });
});

test('it gives an exec logged without an imp ID with none', () => {
  const ctx = setupTest();

  const event = toLoggedEvent(
    {
      ...ctx.place,
      ev: 'AgentExec',
      impId: null,
      name: 'tidy-heron',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
    },
    ctx.views,
  );

  expect(event).toStrictEqual({
    ...ctx.place,
    ev: 'PartEvent',
    imp: null,
    body: {
      ev: 'AgentExec',
      name: 'tidy-heron',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
    },
  });
});

test('it gives a failed set-up of the broker with its reason and the imp ID', () => {
  const ctx = setupTest();

  const event = toLoggedEvent(
    {
      ...ctx.place,
      ev: 'broker.setup-failed',
      impId: 'imp-heron',
      name: 'tidy-heron',
      reason: 'the install did not finish within 10000 ms',
    },
    ctx.views,
  );

  expect(event).toStrictEqual({
    ...ctx.place,
    ev: 'PartEvent',
    imp: null,
    body: {
      ev: 'broker.setup-failed',
      impID: 'imp-heron',
      name: 'tidy-heron',
      reason: 'the install did not finish within 10000 ms',
    },
  });
});

test.each(['MoveStarted', 'MoveAborted'] as const)(
  'it gives a %s event with the name and the ID of its imp',
  (ev) => {
    const ctx = setupTest();

    const event = toLoggedEvent(
      { ...ctx.place, ev, name: 'tidy-heron', impId: 'imp-heron' },
      ctx.views,
    );

    expect(event).toStrictEqual({
      ...ctx.place,
      ev: 'PartEvent',
      imp: null,
      body: { ev, name: 'tidy-heron', impID: 'imp-heron' },
    });
  },
);
