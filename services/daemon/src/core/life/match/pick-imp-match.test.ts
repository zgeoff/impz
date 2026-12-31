import { expect, test } from 'bun:test';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmPhase } from '../../../vm/runtime/vm-runtime';
import { pickImpMatch } from './pick-imp-match';
import type { OperationVMs } from './types';

test.each(['running', 'sleeping', 'stopped', 'error', 'creating'] as const)(
  'it settles an imp that is %s and has no VM on the host',
  (state) => {
    const picked = pickImpMatch({ state, vmId: 'v_1' }, undefined, {
      held: new Set(),
      booted: new Set(),
      wakes: new Set(),
      sleeps: new Set(),
      captures: new Set(),
    });

    expect(picked).toStrictEqual({ kind: 'settle' });
  },
);

test.each([
  { phase: 'running', open: 'none', hasLiveStrays: false, match: { kind: 'settle' } },
  { phase: 'unresponsive', open: 'none', hasLiveStrays: false, match: { kind: 'settle' } },
  { phase: 'paused', open: 'none', hasLiveStrays: false, match: { kind: 'resume' } },
  {
    phase: 'running',
    open: 'sleeps',
    hasLiveStrays: false,
    match: { kind: 'hold', error: 'could not stop a VM a sleep left' },
  },
  {
    phase: 'paused',
    open: 'sleeps',
    hasLiveStrays: true,
    match: { kind: 'hold', error: 'could not stop a VM a sleep left' },
  },
  { phase: 'running', open: 'captures', hasLiveStrays: false, match: { kind: 'settle' } },
  {
    phase: 'paused',
    open: 'captures',
    hasLiveStrays: false,
    match: { kind: 'hold', error: 'could not stop a VM a memory capture left' },
  },
  {
    phase: 'paused',
    open: 'none',
    hasLiveStrays: true,
    match: { kind: 'hold', error: "impd could not stop the VMs that share this imp's socket" },
  },
  {
    phase: 'running',
    open: 'none',
    hasLiveStrays: true,
    match: { kind: 'hold', error: "impd could not stop the VMs that share this imp's socket" },
  },
] as const satisfies readonly {
  phase: VmPhase;
  open: 'none' | keyof OperationVMs;
  hasLiveStrays: boolean;
  match: object;
}[])(
  'it picks $match for a running imp whose own VM is $phase, with live strays $hasLiveStrays and open work in $open',
  (row) => {
    const work = {
      held: new Set<string>(),
      booted: new Set<string>(),
      wakes: new Set<string>(),
      sleeps: new Set<string>(),
      captures: new Set<string>(),
      none: new Set<string>(),
    };

    work[row.open].add('v_1');

    const picked = pickImpMatch(
      { state: 'running', vmId: 'v_1' },
      {
        handle: buildFirecrackerHandle('v_1'),
        phase: row.phase,
        hasStrays: row.hasLiveStrays,
        hasLiveStrays: row.hasLiveStrays,
      },
      work,
    );

    expect(picked).toStrictEqual(row.match);
  },
);

test.each([
  { phase: 'running', open: 'none', hasStrays: false, match: { kind: 'adopt' } },
  { phase: 'paused', open: 'none', hasStrays: false, match: { kind: 'adopt' } },
  { phase: 'loaded', open: 'none', hasStrays: false, match: { kind: 'adopt' } },
  { phase: 'unresponsive', open: 'none', hasStrays: false, match: { kind: 'adopt' } },
  {
    phase: 'launched',
    open: 'none',
    hasStrays: false,
    match: { kind: 'stop', error: 'impd could not stop a VM that no record owns' },
  },
  {
    phase: 'running',
    open: 'none',
    hasStrays: true,
    match: { kind: 'discard', error: "impd could not stop the VMs that share this imp's socket" },
  },
  {
    phase: 'running',
    open: 'booted',
    hasStrays: false,
    match: { kind: 'discard', error: 'could not stop a VM that a cold boot left' },
  },
  { phase: 'running', open: 'held', hasStrays: true, match: { kind: 'leave' } },
] as const satisfies readonly {
  phase: VmPhase;
  open: 'none' | keyof OperationVMs;
  hasStrays: boolean;
  match: object;
}[])(
  'it picks $match for a sleeping imp beside a VM that is $phase, with strays $hasStrays and the VM in $open',
  (row) => {
    const work = {
      held: new Set<string>(),
      booted: new Set<string>(),
      wakes: new Set<string>(),
      sleeps: new Set<string>(),
      captures: new Set<string>(),
      none: new Set<string>(),
    };

    work[row.open].add('v_1');

    const picked = pickImpMatch(
      { state: 'sleeping', vmId: null },
      {
        handle: buildFirecrackerHandle('v_1'),
        phase: row.phase,
        hasStrays: row.hasStrays,
        hasLiveStrays: false,
      },
      work,
    );

    expect(picked).toStrictEqual(row.match);
  },
);

test('it holds the VM of a wake that its undo could not stop, for an imp that still sleeps', () => {
  const picked = pickImpMatch(
    { state: 'sleeping', vmId: null },
    {
      handle: buildFirecrackerHandle('v_1'),
      phase: 'paused',
      hasStrays: false,
      hasLiveStrays: false,
    },
    {
      held: new Set(['v_1']),
      booted: new Set(),
      wakes: new Set(['v_1']),
      sleeps: new Set(),
      captures: new Set(),
    },
  );

  expect(picked).toStrictEqual({ kind: 'hold', error: 'could not stop a VM a wake left' });
});

test.each([
  { state: 'running', vmId: 'v_2' },
  { state: 'error', vmId: null },
  { state: 'creating', vmId: null },
  { state: 'stopped', vmId: null },

  // the row of a stopped imp owns no VM, whatever ID an older impd left in it
  { state: 'stopped', vmId: 'v_1' },
] as const)(
  'it stops a VM beside an imp that is $state and names $vmId, when no open work holds the VM',
  (imp) => {
    const picked = pickImpMatch(
      imp,
      {
        handle: buildFirecrackerHandle('v_1'),
        phase: 'running',
        hasStrays: false,
        hasLiveStrays: false,
      },
      {
        held: new Set(),
        booted: new Set(['v_1']),
        wakes: new Set(),
        sleeps: new Set(),
        captures: new Set(),
      },
    );

    expect(picked).toStrictEqual({
      kind: 'stop',
      error: 'impd could not stop a VM that no record owns',
    });
  },
);

test('it leaves the paused VM of an imp in error as it is', () => {
  const picked = pickImpMatch(
    { state: 'error', vmId: 'v_1' },
    {
      handle: buildFirecrackerHandle('v_1'),
      phase: 'paused',
      hasStrays: true,
      hasLiveStrays: true,
    },
    {
      held: new Set(),
      booted: new Set(),
      wakes: new Set(),
      sleeps: new Set(),
      captures: new Set(),
    },
  );

  expect(picked).toStrictEqual({ kind: 'settle' });
});
