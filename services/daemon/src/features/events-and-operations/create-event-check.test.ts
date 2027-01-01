import { expect, test } from 'bun:test';
import { EVENT_VERSION } from '@impz/api';
import { buildImpdLog } from '../../impd/build-impd-log';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildMockGovernorDecision } from '../../test-utils/vm/build-mock-governor-decision';
import { createEventCheck } from './create-event-check';

function setupTest() {
  const clock = { durationMs: 0 };
  const logs = captureImpdLogs();
  const isValid = createEventCheck({ now: () => clock.durationMs, log: buildImpdLog('events') });

  return { clock, logs, isValid };
}

test('it passes an event that the schema accepts, and logs nothing', () => {
  const ctx = setupTest();
  const isValid = ctx.isValid(buildMockGovernorDecision());

  expect(isValid).toBe(true);
  expect(ctx.logs).toStrictEqual([]);
});

test('it logs an event that fails the schema once, however many streams check it', () => {
  const ctx = setupTest();

  // no imp is named with a space
  const event = buildMockGovernorDecision({ name: 'boot template' });
  const checks = [ctx.isValid(event), ctx.isValid(event), ctx.isValid(event)];

  expect(checks).toStrictEqual([false, false, false]);

  expect(ctx.logs).toStrictEqual([
    'INFO impd.events dropped 1 GovernorDecision event(s) that fail the event schema; the latest at name: must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
  ]);
});

test('it logs the drops of one type at most every 5 minutes, with the count since', () => {
  const ctx = setupTest();

  ctx.isValid(buildMockGovernorDecision({ name: 'Bad' }));

  ctx.clock.durationMs = 60_000;

  ctx.isValid(buildMockGovernorDecision({ name: 'Worse' }));
  ctx.isValid(buildMockGovernorDecision({ name: '1st' }));

  ctx.clock.durationMs = 5 * 60_000;

  ctx.isValid(buildMockGovernorDecision({ name: 'Last' }));

  expect(ctx.logs).toStrictEqual([
    'INFO impd.events dropped 1 GovernorDecision event(s) that fail the event schema; the latest at name: must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
    'INFO impd.events dropped 3 GovernorDecision event(s) that fail the event schema; the latest at name: must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
  ]);
});

test('it keeps a log interval for each event type', () => {
  const ctx = setupTest();

  ctx.isValid(buildMockGovernorDecision({ name: 'Bad' }));

  ctx.isValid({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date('2026-10-02T12:00:00Z'),
    seq: 12,
    logId: 'log-a',
    ev: 'CheckpointAdded',
    name: 'Bad',
    checkpoint: { id: 'id-1', createdAt: new Date('2026-10-02T12:00:00Z'), diskMib: 1024 },
  });

  expect(ctx.logs).toStrictEqual([
    'INFO impd.events dropped 1 GovernorDecision event(s) that fail the event schema; the latest at name: must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
    'INFO impd.events dropped 1 CheckpointAdded event(s) that fail the event schema; the latest at name: must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
  ]);
});
