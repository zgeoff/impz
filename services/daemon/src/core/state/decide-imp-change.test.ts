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
    via: 'saved memory',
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
      how: 'woke',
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
    how: 'woke',
    vmID: 'v_old',
    firecrackerVersion: 'v1.17.0',
    detail: {},
  });

  expect(change).toBeNull();
});

test.each([
  { current: 'v_oak', observed: 'v_beech', owner: 'v_beech' },
  { current: 'v_beech', observed: 'v_oak', owner: 'v_beech' },
])('it ignores a late failure for $observed when $current is now running', (row) => {
  const change = decideImpChange(
    { state: 'running', vmId: row.current },
    {
      kind: 'failed',
      expected: { state: 'running', vmId: row.observed },
      survivor: null,
      error: 'gone',
      fault: { owners: new Set([row.owner]), seenAt: 42, bootID: 'host-1' },
    },
  );

  expect(change).toBeNull();
});

test('it refuses to clear a survivor when the failure names an earlier VM', () => {
  const current = { state: 'error', vmId: 'v_survivor' } as const;

  const change = decideImpChange(current, {
    kind: 'failed',
    expected: current,
    survivor: null,
    endedVM: 'v_earlier',
    error: 'gone',
    fault: { owners: new Set(['v_earlier']), seenAt: 42, bootID: 'host-1' },
  });

  expect(change).toBeNull();
});

test.each([
  { state: 'error', vmId: 'v_new' },
  { state: 'error', vmId: null },
  { state: 'running', vmId: 'v_old' },
] as const)('it ignores an old survivor exit in $state with $vmId', (imp) => {
  const change = decideImpChange(imp, {
    kind: 'survivor-exited',
    vmID: 'v_old',
    expected: imp,
  });

  expect(change).toBeNull();
});

test('it records the existing stopped event when a kernel fault holds the survivor disk', () => {
  const imp = { state: 'error', vmId: 'v_old' } as const;

  const change = decideImpChange(imp, {
    kind: 'survivor-exited',
    vmID: 'v_old',
    expected: imp,
    fault: { owners: new Set(['v_old']), seenAt: 42, bootID: 'host-1' },
  });

  expect(change).toStrictEqual({
    state: 'stopped',
    reason: 'stopped',
    vmId: null,
    hasOopsHold: true,
    oopsBootId: 'host-1',
    error: 'a kernel oops killed firecracker',
  });
});

test('it leaves a new VM of the same imp free of a previous VM’s fault', () => {
  const current = { state: 'running', vmId: 'v_new' } as const;

  const change = decideImpChange(current, {
    kind: 'stopped',
    how: 'vm-gone',
    expected: current,
    awakeUntil: new Date(300),
    oom: false,
    fault: { bootID: 'host-2', seenAt: 300, owners: new Set(['v_old']) },
  });

  expect(change).toStrictEqual({
    state: 'stopped',
    reason: 'repaired',
    vmId: null,
    nextBootCause: 'recovery',
    awakeUntil: new Date(300),
  });
});

test('it boots an imp cold next once a guest may have resumed from its saved memory', () => {
  const change = decideImpChange({ state: 'sleeping', vmId: null }, { kind: 'memory-spent' });

  expect(change).toStrictEqual({
    state: 'sleeping',
    reason: null,
    nextBootCause: 'wake_fallback',
  });
});

test('it lets an imp wake again once the memory that no guest ran from is back', () => {
  const current = { state: 'sleeping', vmId: null } as const;

  const change = decideImpChange(current, {
    kind: 'sleeping',
    how: 'memory-back',
    expected: current,
  });

  expect(change).toStrictEqual({ state: 'sleeping', reason: null, nextBootCause: null });
});

test.each([
  { name: 'awake', imp: { state: 'running', vmId: 'v_live' } },
  { name: 'stopped', imp: { state: 'stopped', vmId: null } },
] as const)('it refuses to spend the saved memory of an imp that is $name', (row) => {
  const change = decideImpChange(row.imp, { kind: 'memory-spent' });

  expect(change).toBeNull();
});

test('it refuses to take over a VM beside the one that the row names', () => {
  const current = { state: 'running', vmId: 'v_live' } as const;

  const change = decideImpChange(current, {
    kind: 'running',
    how: 'adopted',
    vmID: 'v_other',
    expected: current,
  });

  expect(change).toBeNull();
});

test.each([
  { kind: 'stopped', how: 'memory-gone' },
  { kind: 'sleeping', how: 'memory-kept' },
] as const)('it refuses the end of a wake as $how for an imp that is awake', (fact) => {
  const current = { state: 'running', vmId: 'v_live' } as const;

  const change = decideImpChange(current, {
    ...fact,
    vmID: 'v_resume',
    fault: null,
    expected: current,
  });

  expect(change).toBeNull();
});

test('it keeps an imp asleep when its wake ended before the guest ran', () => {
  const current = { state: 'sleeping', vmId: null } as const;

  const change = decideImpChange(current, {
    kind: 'sleeping',
    how: 'memory-kept',
    vmID: 'v_resume',
    trigger: 'resume failed',
    expected: current,
    fault: { bootID: 'host-3', seenAt: 410, owners: new Set(['v_resume']) },
  });

  expect(change).toStrictEqual({
    state: 'sleeping',
    reason: 'stopped',
    detail: { trigger: 'resume failed' },
    vmId: null,
    hasOopsHold: true,
    oopsBootId: 'host-3',
    error: 'a kernel oops killed firecracker',
  });
});

test('it leaves an imp asleep when its VM died after its sleep saved the memory', () => {
  const current = { state: 'running', vmId: 'v_live' } as const;

  const change = decideImpChange(current, {
    kind: 'sleeping',
    how: 'vm-gone',
    expected: current,
    sleptAt: new Date(300),
    oom: false,
    fault: null,
  });

  expect(change).toStrictEqual({
    state: 'sleeping',
    reason: 'repaired',
    vmId: null,
    sleptAt: new Date(300),
    awakeUntil: new Date(300),
  });
});

test('it holds the disk of a resumed VM that died before a fallback boot', () => {
  const current = { state: 'sleeping', vmId: null } as const;

  const change = decideImpChange(current, {
    kind: 'stopped',
    how: 'memory-gone',
    vmID: 'v_resume',
    trigger: 'resume failed',
    expected: current,
    fault: { bootID: 'host-3', seenAt: 410, owners: new Set(['v_resume']) },
  });

  expect(change).toStrictEqual({
    state: 'stopped',
    reason: 'stopped',
    detail: { trigger: 'resume failed' },
    vmId: null,
    nextBootCause: 'wake_fallback',
    hasOopsHold: true,
    oopsBootId: 'host-3',
    error: 'a kernel oops killed firecracker',
  });
});

test('it ignores a reused thread ID when the VM started after the host fault', () => {
  const current = { state: 'running', vmId: 'v_fern', awakeSince: new Date(500) } as const;

  const changed = decideImpChange(current, {
    kind: 'stopped',
    expected: current,
    fault: { owners: new Set(['v_fern']), seenAt: 499, bootID: 'old' },
  });

  expect(changed).toStrictEqual({ state: 'stopped', reason: 'stopped', vmId: null });
});

test.each([
  { state: 'sleeping', vmId: null, allowed: true },
  { state: 'stopped', vmId: null, allowed: true },
  { state: 'error', vmId: null, allowed: true },
  { state: 'error', vmId: 'v_survivor', allowed: false },
  { state: 'running', vmId: 'v_live', allowed: false },
  { state: 'creating', vmId: null, allowed: false },
] as const)('it checks the disk swap from $state with $vmId', (row) => {
  const change = decideImpChange(row, {
    kind: 'disk-swapped',
    durationMs: 420,
    steps: { stage: 300, halt: 100, swap: 20 },
    expected: row,
    checkpointId: 'older',
    diskBytes: 4096,
    needsNewIdentity: true,
  });

  const expected = row.allowed
    ? ({
        state: 'stopped',
        reason: 'restored',
        error: null,
        sleptAt: null,
        nextBootCause: 'restore',
        detail: {
          trigger: 'older',
          durationMs: 420,
          steps: { stage: 300, halt: 100, swap: 20 },
        },
      } as const)
    : null;

  expect(change).toStrictEqual(expected);
});

test.each([
  { state: 'running', vmId: 'a', vmID: 'a', allowed: true },
  { state: 'running', vmId: 'a', vmID: 'b', allowed: false },
  { state: 'running', vmId: null, vmID: null, allowed: false },
  { state: 'sleeping', vmId: null, vmID: null, allowed: false },
  { state: 'error', vmId: 'a', vmID: 'a', allowed: false },
  { state: 'error', vmId: null, vmID: null, allowed: true },
  { state: 'stopped', vmId: null, vmID: null, allowed: true },
] as const)('it checks a fitted disk on $state with $vmId and $vmID', (row) => {
  const current = { ...row, diskBytes: 128, isDiskGrowPending: true };

  const change = decideImpChange(current, {
    kind: 'disk-fitted',
    expected: current,
    vmID: row.vmID,
  });

  if (row.allowed) {
    expect(change).toMatchObject({
      state: row.state,
      reason: null,
      disk: { bytes: 128, pending: false },
    });
  } else {
    expect(change).toBeNull();
  }
});

test.each([
  { state: 'creating', vmId: null, allowed: true },
  { state: 'error', vmId: null, allowed: false },
  { state: 'stopped', vmId: null, allowed: false },
  { state: 'sleeping', vmId: null, allowed: false },
  { state: 'running', vmId: 'v_live', allowed: false },
] as const)('it checks the first disk of an imp in $state with $vmId', (row) => {
  const current = { ...row, diskBytes: 128, isDiskGrowPending: false };

  const change = decideImpChange(current, {
    kind: 'disk-made',
    expected: current,
    diskBytes: 256,
    isGrowPending: true,
  });

  const expected = row.allowed
    ? { state: row.state, reason: null, disk: { bytes: 256, pending: true } }
    : null;

  expect(change).toStrictEqual(expected);
});

test.each([
  { state: 'stopped', vmId: null, allowed: true },
  { state: 'sleeping', vmId: null, allowed: true },
  { state: 'error', vmId: 'v_survivor', allowed: false },
  { state: 'running', vmId: 'v_live', allowed: false },
] as const)('it checks a write to the disk by an unnamed VM in $state with $vmId', (row) => {
  const current = { ...row, diskBytes: 128, isDiskGrowPending: true };
  const change = decideImpChange(current, { kind: 'disk-written', expected: current });

  const expected = row.allowed
    ? { state: row.state, reason: null, disk: { bytes: 128, pending: true } }
    : null;

  expect(change).toStrictEqual(expected);
});

test('it accepts a smaller measurement but rejects shrinking as a growth', () => {
  const imp = { state: 'sleeping', vmId: null, diskBytes: 128, isDiskGrowPending: true } as const;
  const grown = decideImpChange(imp, { kind: 'disk-grown', expected: imp, diskBytes: 64 });
  const measured = decideImpChange(imp, { kind: 'disk-measured', expected: imp, diskBytes: 64 });

  expect(grown).toBeNull();

  expect(measured).toMatchObject({
    state: 'sleeping',
    reason: null,
    disk: { bytes: 64, pending: true },
  });
});

test('it releases only the exact held status that the host check observed', () => {
  const held = { state: 'stopped', vmId: null, hasOopsHold: true, oopsBootId: null } as const;
  const free = { ...held, hasOopsHold: false };
  const fact = { kind: 'rebooted', observed: held } as const;

  expect(decideImpChange(held, fact)).toStrictEqual({
    state: 'stopped',
    reason: 'repaired',
    hasOopsHold: false,
    oopsBootId: null,
  });

  expect(decideImpChange({ ...held }, fact)).toBeNull();
  expect(decideImpChange(free, { kind: 'rebooted', observed: free })).toBeNull();
});
