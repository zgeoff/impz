import { expect, test } from 'bun:test';
import { toLifeEvent } from './to-life-event';

test.each([
  { kind: 'ImpAdded', event: 'created' },
  { kind: 'ImpRemoved', event: 'removed' },
])('it names $kind $event', (row) => {
  const event = toLifeEvent({ kind: row.kind, payload: { imp: { name: 'cedar' } } });

  expect(event).toStrictEqual({ kind: row.event, imp: { name: 'cedar' }, body: {} });
});

test('it names a change by its reason, with the detail as the body', () => {
  const event = toLifeEvent({
    kind: 'ImpChanged',
    payload: {
      ev: 'ImpChanged',
      imp: { name: 'cedar', state: 'running' },
      reason: 'woke',
      detail: { durationMs: 40 },
    },
  });

  expect(event).toStrictEqual({ kind: 'woke', imp: { name: 'cedar' }, body: { durationMs: 40 } });
});

test('it gives a change without a detail an empty body', () => {
  const event = toLifeEvent({
    kind: 'ImpChanged',
    payload: { imp: { name: 'cedar' }, reason: 'held' },
  });

  expect(event).toStrictEqual({ kind: 'held', imp: { name: 'cedar' }, body: {} });
});

test('it hands on a decision about host memory', () => {
  const payload = { ev: 'GovernorDecision', decision: 'admitted' };
  const event = toLifeEvent({ kind: 'GovernorDecision', payload });

  expect(event).toStrictEqual({ kind: 'GovernorDecision', imp: null, body: payload });
});

test.each([
  { why: 'a change that is no JSON', kind: 'ImpChanged', payload: undefined },
  { why: 'an added imp that is no JSON', kind: 'ImpAdded', payload: undefined },
  { why: 'a removed imp that is no JSON', kind: 'ImpRemoved', payload: undefined },
  {
    why: 'a change with a detail that is no object',
    kind: 'ImpChanged',
    payload: { imp: { name: 'cedar' }, reason: 'woke', detail: null },
  },
  {
    why: 'a reason of a newer release',
    kind: 'ImpChanged',
    payload: { imp: { name: 'cedar' }, reason: 'dreamed' },
  },
  { why: 'a kind of a newer release', kind: 'ImpCloned', payload: {} },
])('it marks $why unreadable', (row) => {
  const event = toLifeEvent(row);

  expect(event).toStrictEqual({ kind: 'Unreadable', imp: null, body: {} });
});

test.each([
  'CheckpointAdded',
  'CheckpointRemoved',
  'AgentExec',
  'broker.setup-failed',
  'core.event',
  'operation.started',
])('it leaves out %s', (kind) => {
  const event = toLifeEvent({ kind, payload: {} });

  expect(event).toBeNull();
});
