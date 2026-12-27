import { expect, test } from 'bun:test';
import { decideImpChange } from './decide-imp-change';

test('it clears the sleeping VM and keeps the sleep details', () => {
  const change = decideImpChange(
    { state: 'running', vmId: 'v_live' },
    { kind: 'sleeping', vmID: 'v_live', sleptAt: new Date(100), detail: { trigger: 'idle' } },
  );

  expect(change).toStrictEqual({
    reason: 'slept',
    state: 'sleeping',
    vmId: null,
    sleptAt: new Date(100),
    detail: { trigger: 'idle' },
  });
});

test('it puts a new memory fork to sleep before its first VM', () => {
  const change = decideImpChange(
    { state: 'creating', vmId: null },
    { kind: 'sleeping', vmID: null, sleptAt: new Date(200), detail: { prepareMs: 0 } },
  );

  expect(change).toStrictEqual({
    reason: 'slept',
    state: 'sleeping',
    vmId: null,
    sleptAt: new Date(200),
    detail: { prepareMs: 0 },
    via: 'memory fork',
  });
});

test.each([
  { state: 'running', vmId: 'v_new', sleepingVM: 'v_old' },
  { state: 'error', vmId: 'v_old', sleepingVM: 'v_old' },
  { state: 'stopped', vmId: null, sleepingVM: null },
  { state: 'running', vmId: null, sleepingVM: null },
  { state: 'creating', vmId: 'v_live', sleepingVM: 'v_live' },
] as const)('it refuses a sleep of $sleepingVM in $state with $vmId', (row) => {
  const change = decideImpChange(row, {
    kind: 'sleeping',
    vmID: row.sleepingVM,
    sleptAt: new Date(100),
    detail: {},
  });

  expect(change).toBeNull();
});

test('it names the VM that woke and clears the sleep time and error', () => {
  const change = decideImpChange(
    { state: 'sleeping', vmId: null },
    {
      kind: 'running',
      vmID: 'v_new',
      firecrackerVersion: 'v1.17.0',
      detail: { durationMs: 23 },
    },
  );

  expect(change).toStrictEqual({
    state: 'running',
    reason: 'woke',
    vmId: 'v_new',
    error: null,
    sleptAt: null,
    firecrackerVersion: 'v1.17.0',
    detail: { durationMs: 23 },
  });
});

test.each([
  { state: 'running', vmId: 'v_live' },
  { state: 'stopped', vmId: null },
  { state: 'sleeping', vmId: 'v_live' },
] as const)('it refuses a wake in $state with $vmId', (imp) => {
  const change = decideImpChange(imp, {
    kind: 'running',
    vmID: 'v_old',
    firecrackerVersion: 'v1.17.0',
    detail: {},
  });

  expect(change).toBeNull();
});
