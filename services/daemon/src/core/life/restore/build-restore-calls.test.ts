import { expect, test } from 'bun:test';
import { LeaseLostError } from '../../../vm/runtime/lease-lost-error';
import { NoJailCgroupError } from '../../../vm/runtime/no-jail-cgroup-error';
import { pickChildBoot as pickRestoreBoot } from '../boot/pick-child-boot';

test.each([
  { state: 'running', phase: 'running', child: null, action: 'keep' },
  { state: 'error', phase: 'running', child: null, action: 'stop' },
  { state: 'running', phase: 'paused', child: null, action: 'stop' },
  { state: 'stopped', phase: null, child: null, action: 'launch' },
  {
    state: 'stopped',
    phase: 'gone',
    child: { state: 'failed', template: true, code: 'interrupted' },
    action: 'kernel',
  },
  {
    state: 'stopped',
    phase: 'gone',
    child: { state: 'failed', template: true, code: 'step_failed' },
    action: 'kernel',
  },
  {
    state: 'stopped',
    phase: 'gone',
    child: { state: 'failed', template: true, code: 'boot_refused' },
    action: 'fail',
  },
  {
    state: 'stopped',
    phase: 'gone',
    child: { state: 'failed', template: false, code: 'admission_lost' },
    action: 'refused',
  },
  {
    state: 'stopped',
    phase: 'gone',
    child: { state: 'failed', template: false, code: 'step_failed' },
    action: 'fail',
  },
  {
    state: 'stopped',
    phase: 'running',
    child: { state: 'succeeded', template: false, code: null },
    action: 'adopt',
  },
  {
    state: 'stopped',
    phase: 'gone',
    child: { state: 'succeeded', template: true, code: null },
    action: 'fail',
  },
  {
    state: 'stopped',
    phase: 'paused',
    child: { state: 'failed', template: true, code: 'step_failed' },
    action: 'survivor',
  },
  {
    state: 'stopped',
    phase: 'running',
    child: { state: 'missing', template: false, code: null },
    action: 'survivor',
  },
  {
    state: 'stopped',
    phase: 'gone',
    child: { state: 'missing', template: false, code: null },
    action: 'fail',
  },
  {
    state: 'stopped',
    phase: 'running',
    child: { state: 'running', template: false, code: null },
    action: 'wait',
  },
] as const)('it chooses $action for $state with a $phase VM and $child', (row) => {
  expect(pickRestoreBoot(row)).toBe(row.action);
});

test.each([new LeaseLostError('no lease'), new NoJailCgroupError()])(
  'it preserves the refusal to fall back after %s',
  (failure) => {
    expect(
      pickRestoreBoot({
        phase: 'gone',
        state: 'stopped',
        child: { state: 'failed', template: true, code: failure.code },
      }),
    ).toBe('fail');
  },
);
