import { expect, test } from 'bun:test';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import type { ImpEvent } from '@impz/client';
import { formatEvent } from './format-event';

test.each<[string, ImpEvent, string]>([
  [
    'an imp added',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'ImpAdded',
      reason: 'created',
      imp: buildMockImp({ name: 'dev', state: 'running' }),
    },
    '2026-01-02T03:04:05.000Z ImpAdded dev running',
  ],
  [
    'an imp changed',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'ImpChanged',
      reason: 'slept',
      imp: buildMockImp({ name: 'dev', state: 'sleeping' }),
    },
    '2026-01-02T03:04:05.000Z ImpChanged dev sleeping',
  ],
  [
    'an imp removed',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'ImpRemoved',
      imp: buildMockImp({ name: 'dev', state: 'stopped' }),
    },
    '2026-01-02T03:04:05.000Z ImpRemoved dev',
  ],
  [
    'a checkpoint added',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'CheckpointAdded',
      name: 'dev',
      checkpoint: { id: 'ck-1', createdAt: new Date('2026-01-02T03:04:05.000Z'), diskMib: 1024 },
    },
    '2026-01-02T03:04:05.000Z CheckpointAdded dev ck-1',
  ],
  [
    'a checkpoint removed',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'CheckpointRemoved',
      name: 'dev',
      checkpoint: { id: 'ck-1', createdAt: new Date('2026-01-02T03:04:05.000Z'), diskMib: 1024 },
    },
    '2026-01-02T03:04:05.000Z CheckpointRemoved dev ck-1',
  ],
  [
    'a governor decision',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'GovernorDecision',
      decision: 'refused',
      name: 'dev',
      trigger: 'wake',
      usedMib: 3072,
      budgetMib: 4096,
    },
    '2026-01-02T03:04:05.000Z GovernorDecision dev refused',
  ],
  [
    'an agent exec',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'AgentExec',
      name: 'dev',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'git',
    },
    '2026-01-02T03:04:05.000Z AgentExec dev git',
  ],
  [
    'a failed set-up of the broker',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'broker.setup-failed',
      name: 'dev',
      reason: 'the install did not finish within 10000 ms',
    },
    '2026-01-02T03:04:05.000Z broker.setup-failed dev the install did not finish within 10000 ms',
  ],
  [
    'a reset',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'Reset',
    },
    '2026-01-02T03:04:05.000Z Reset',
  ],
  [
    'a position',
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date('2026-01-02T03:04:05.000Z'),
      seq: 12,
      logID: 'log-a',
      ev: 'Position',
    },
    '2026-01-02T03:04:05.000Z Position',
  ],
])('#formatEvent puts %s on one line', (_kind, event, line) => {
  expect(formatEvent(event)).toBe(line);
});
