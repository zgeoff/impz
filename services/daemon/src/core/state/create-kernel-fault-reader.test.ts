import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { createKernelFaultReader } from './create-kernel-fault-reader';

function setupTest() {
  const state = {
    sampling: false,
    baseline: false,
    at: 100,
    startedAtMs: 80,
    owners: new Set(['v_acorn']),
  };

  const requireSampling = () => {
    if (!state.sampling) {
      throw new Error('The commit attempted to read the host');
    }
  };

  const faults = createKernelFaultReader({
    readOopsSeenAt: (includeBaseline) => {
      requireSampling();

      return state.baseline && !includeBaseline ? null : state.at;
    },
    readCurrentBootId: () => {
      requireSampling();

      return 'boot-oak';
    },
    sampleOopsOwners: requireSampling,
    readOopsOwners: () => {
      requireSampling();

      return state.owners;
    },
    readVMStart: () => {
      requireSampling();

      return state.startedAtMs;
    },
  });

  return { state, faults };
}

test('it reads no host files before the first sample, even when a recovered VM ends', () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord({ vmId: 'v_acorn', awakeSince: null });

  ctx.faults.rememberStartup(imp);

  const ending = ctx.faults.readVMEndFact(imp, { kind: 'stopped' });

  expect(ending).toStrictEqual({ kind: 'stopped', unexpected: false, fault: null });
});

test('it uses the sampled owners and launch time for a recovered VM after the host clock moves back', () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord({ vmId: 'v_acorn', awakeSince: null });

  ctx.faults.rememberStartup(imp);

  ctx.state.baseline = true;
  ctx.state.sampling = true;

  ctx.faults.sampleKernelFault(imp);

  ctx.state.sampling = false;

  ctx.state.owners.clear();

  ctx.state.at = 20;
  ctx.state.startedAtMs = 130;

  const ending = ctx.faults.readVMEndFact(imp, { kind: 'stopped' });

  expect(ending).toStrictEqual({
    kind: 'stopped',
    unexpected: false,
    fault: {
      bootID: 'boot-oak',
      seenAt: 100,
      owners: new Set(['v_acorn']),
      vmOrder: new Map(),
    },
  });
});

test('it keeps a fault already present at startup out of a later VM commit', () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord({ vmId: 'v_acorn', awakeSince: null });

  ctx.state.baseline = true;
  ctx.state.sampling = true;

  ctx.faults.sampleKernelFault(imp);

  ctx.state.sampling = false;

  const ending = ctx.faults.readVMEndFact(imp, {
    kind: 'failed',
    error: 'stopped early',
    survivor: null,
  });

  expect(ending).toStrictEqual({
    kind: 'failed',
    error: 'stopped early',
    survivor: null,
    fault: null,
  });
});

test('it leaves a different row VM free of a remembered replacement boot fault', () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord({ state: 'error', vmId: 'v_current' });

  ctx.faults.rememberEnd(imp.id, {
    kind: 'boot',
    vmID: 'v_replacement',
    rowVMID: 'v_stopped',
    unexpected: true,
    fault: { seenAt: 100, bootID: 'boot-oak', owners: new Set(['v_replacement']) },
  });

  const ending = ctx.faults.readVMEndFact(imp, {
    kind: 'failed',
    error: 'VM exited',
    survivor: null,
  });

  expect(ending).toStrictEqual({ kind: 'failed', error: 'VM exited', survivor: null, fault: null });
});
