import { expect, test } from 'bun:test';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { toApiCheckpoint } from '../../api/to-api-checkpoint';
import { buildMockCheckpointRecord } from '../../test-utils/imp-ops/build-mock-checkpoint-record';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { readApiEvent } from './read-api-event';

test.each(['created', 'appeared'] as const)('it presents an imp that is %s', async (reason) => {
  const presented = buildMockImp({ name: 'tidy-heron' });

  const event = await readApiEvent(
    { ev: 'ImpAdded', reason, imp: buildMockImpRecord(), seq: 4, at: new Date(1_800_000_000_000) },
    {
      readFull: () => Promise.resolve(presented),
      readRecord: () => {
        throw new Error('the caller still sees this imp');
      },
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logId: 'log-a',
    ev: 'ImpAdded',
    reason,
    imp: presented,
  });
});

test('it keeps a change’s reason and detail', async () => {
  const presented = buildMockImp({ name: 'tidy-heron' });

  const event = await readApiEvent(
    {
      ev: 'ImpChanged',
      imp: buildMockImpRecord(),
      reason: 'booted',
      detail: { durationMs: 900 },
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    {
      readFull: () => Promise.resolve(presented),
      readRecord: () => {
        throw new Error('the caller still sees this imp');
      },
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logId: 'log-a',
    ev: 'ImpChanged',
    reason: 'booted',
    imp: presented,
    detail: { durationMs: 900 },
  });
});

test('it presents a removed imp', async () => {
  const presented = buildMockImp({ name: 'tidy-heron' });

  const event = await readApiEvent(
    {
      ev: 'ImpRemoved',
      cause: 'removed',
      imp: buildMockImpRecord(),
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    {
      readFull: () => Promise.resolve(presented),
      readRecord: () => {
        throw new Error('the caller still sees this imp');
      },
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logId: 'log-a',
    ev: 'ImpRemoved',
    imp: presented,
  });
});

test('it presents an imp that left the caller’s sight as removed, from its record alone', async () => {
  const presented = buildMockImp({ name: 'tidy-heron' });

  const event = await readApiEvent(
    {
      ev: 'ImpRemoved',
      cause: 'out-of-sight',
      imp: buildMockImpRecord(),
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    {
      readFull: () => Promise.reject(new Error('the caller no longer sees this imp')),
      readRecord: () => presented,
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logId: 'log-a',
    ev: 'ImpRemoved',
    imp: presented,
  });
});

test('it presents a checkpoint in the API’s shape, with no presenter call', async () => {
  const checkpoint = buildMockCheckpointRecord();

  const event = await readApiEvent(
    {
      ev: 'CheckpointAdded',
      name: 'tidy-heron',
      checkpoint,
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    {
      readFull: () => Promise.reject(new Error('a checkpoint event presents no imp')),
      readRecord: () => {
        throw new Error('a checkpoint event presents no imp');
      },
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logId: 'log-a',
    ev: 'CheckpointAdded',
    name: 'tidy-heron',
    impId: checkpoint.impId,
    checkpoint: toApiCheckpoint(checkpoint),
  });
});

test('it sends a decision of the RAM governor as written, with its imp ID and without its seq', async () => {
  const event = await readApiEvent(
    {
      ev: 'GovernorDecision',
      impId: 'imp-heron',
      decision: 'refused',
      name: 'tidy-heron',
      trigger: 'wake',
      usedMib: 3900,
      budgetMib: 4096,
      neededMib: 200,
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    {
      readFull: () => Promise.reject(new Error('a decision presents no imp')),
      readRecord: () => {
        throw new Error('a decision presents no imp');
      },
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logId: 'log-a',
    ev: 'GovernorDecision',
    decision: 'refused',
    name: 'tidy-heron',
    impId: 'imp-heron',
    trigger: 'wake',
    usedMib: 3900,
    budgetMib: 4096,
    neededMib: 200,
  });
});

test('it sends an exec in an agent as written, with its imp ID and without its seq', async () => {
  const event = await readApiEvent(
    {
      ev: 'AgentExec',
      impId: 'imp-heron',
      name: 'tidy-heron',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
      imp: buildMockImpRecord({ id: 'imp-heron', name: 'tidy-heron' }),
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    {
      readFull: () => Promise.reject(new Error('an exec presents no imp')),
      readRecord: () => {
        throw new Error('an exec presents no imp');
      },
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logId: 'log-a',
    ev: 'AgentExec',
    name: 'tidy-heron',
    impId: 'imp-heron',
    actor: 'token',
    actorName: 'ci',
    tty: false,
    command: 'ls',
  });
});

test('it sends a failed set-up of the broker with its reason and the imp ID', async () => {
  const event = await readApiEvent(
    {
      ev: 'broker.setup-failed',
      impId: 'imp-heron',
      name: 'tidy-heron',
      reason: 'the install did not finish within 10000 ms',
      imp: buildMockImpRecord({ id: 'imp-heron', name: 'tidy-heron' }),
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    {
      readFull: () => Promise.reject(new Error('a failed set-up presents no imp')),
      readRecord: () => {
        throw new Error('a failed set-up presents no imp');
      },
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logId: 'log-a',
    ev: 'broker.setup-failed',
    name: 'tidy-heron',
    impId: 'imp-heron',
    reason: 'the install did not finish within 10000 ms',
  });
});

test('it sends an exec logged without an imp ID with none', async () => {
  const event = await readApiEvent(
    {
      ev: 'AgentExec',
      impId: null,
      name: 'tidy-heron',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    {
      readFull: () => Promise.reject(new Error('an exec presents no imp')),
      readRecord: () => {
        throw new Error('an exec presents no imp');
      },
    },
    'log-a',
  );

  expect(event).not.toHaveProperty('impId');
});
