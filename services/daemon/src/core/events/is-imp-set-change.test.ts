import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/core/build-mock-imp-record';
import { buildMockCheckpointRecord } from '../../test-utils/features/build-mock-checkpoint-record';
import { isImpSetChange } from './is-imp-set-change';

test('it resyncs the imp set for a create', () => {
  expect(isImpSetChange({ ev: 'ImpAdded', imp: buildMockImpRecord() })).toBeTrue();
});

test('it resyncs the imp set for a destroy', () => {
  expect(isImpSetChange({ ev: 'ImpRemoved', imp: buildMockImpRecord() })).toBeTrue();
});

test.each([
  ['resyncs', 'stopped', true],
  ['leaves alone', 'slept', false],
  ['leaves alone', 'booted', false],
  ['leaves alone', 'updated', false],
] as const)('it %s the imp set for a %s change', (_verdict, reason, expected) => {
  expect(isImpSetChange({ ev: 'ImpChanged', imp: buildMockImpRecord(), reason })).toBe(expected);
});

test.each([
  ['resyncs', 'that moves the imp from web', 'web', true],
  ['leaves alone', 'of CPU or port only', undefined, false],
] as const)('it %s the imp set for an update %s', (_verdict, _change, fromHostLabel, expected) => {
  expect(
    isImpSetChange({
      ev: 'ImpChanged',
      imp: buildMockImpRecord(),
      reason: 'updated',
      ...(fromHostLabel !== undefined && { fromHostLabel }),
    }),
  ).toBe(expected);
});

test('it leaves the imp set alone for a checkpoint write', () => {
  expect(
    isImpSetChange({
      ev: 'CheckpointAdded',
      name: 'quiet-otter',
      checkpoint: buildMockCheckpointRecord(),
    }),
  ).toBeFalse();
});

test('it leaves the imp set alone for a failed set-up of the broker', () => {
  expect(
    isImpSetChange({
      ev: 'broker.setup-failed',
      impId: 'imp-1',
      name: 'quiet-otter',
      reason: 'the install did not finish within 10000 ms',
    }),
  ).toBeFalse();
});

test('it leaves the imp set alone for an exec in an agent', () => {
  expect(
    isImpSetChange({
      ev: 'AgentExec',
      impId: 'imp-1',
      name: 'quiet-otter',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
    }),
  ).toBeFalse();
});
