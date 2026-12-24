import { expect, test } from 'bun:test';
import { toCaller } from '../../identity/auth/to-caller';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockLeaseRow } from './test-utils/build-mock-lease-row';
import { isLeaseVisible, toApiLease, toLeaseSummary } from './to-lease-summary';

function setupTest() {
  return {
    viewAs: (principal: ReturnType<typeof buildMockPrincipal>) => toCaller(principal, 1_000_000),
  };
}

test('#toApiLease gives a lease record as the API shows it', () => {
  const until = 1_800_000_060_000;

  const lease = toApiLease(
    'dev',
    buildMockLeaseRow({
      principal: 'token:a',
      label: 'job',
      display: 'ci',
      until,
    }),
  );

  expect(lease).toStrictEqual({
    name: 'dev',
    owner: { principal: 'token:a', display: 'ci', label: 'job' },
    until: new Date(until),
  });
});

test('#isLeaseVisible shows a caller its own lease', () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }] });

  const visible = isLeaseVisible(
    ctx.viewAs(caller),
    buildMockLeaseRow({
      principal: caller.id.sub,
      label: 'job',
      display: caller.display,
    }),
  );

  expect(visible).toBeTrue();
});

test('#isLeaseVisible shows an SSH key its lease stored under the old key holder string', () => {
  const ctx = setupTest();

  const caller = buildMockPrincipal({
    kind: 'ssh',
    id: { iss: 'host:test', sub: 'ssh:SHA256:abc' },
    grants: [{ scope: 'exec', on: 'all' }],
  });

  const visible = isLeaseVisible(
    ctx.viewAs(caller),
    buildMockLeaseRow({ principal: 'key:SHA256:abc', label: 'job' }),
  );

  expect(visible).toBeTrue();
});

test('#isLeaseVisible hides another owner’s lease from an exec caller', () => {
  const ctx = setupTest();

  const visible = isLeaseVisible(
    ctx.viewAs(buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }] })),
    buildMockLeaseRow({
      principal: 'token:other',
      label: 'job',
      display: 'other',
    }),
  );

  expect(visible).toBeFalse();
});

test('#isLeaseVisible hides another owner’s lease from a manage caller limited to some imps', () => {
  const ctx = setupTest();

  const visible = isLeaseVisible(
    ctx.viewAs(buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev'] } }] })),
    buildMockLeaseRow({
      principal: 'token:other',
      label: 'job',
      display: 'other',
    }),
  );

  expect(visible).toBeFalse();
});

test('#isLeaseVisible shows another owner’s lease to a host-wide manage caller', () => {
  const ctx = setupTest();

  const visible = isLeaseVisible(
    ctx.viewAs(buildMockPrincipal()),
    buildMockLeaseRow({
      principal: 'token:other',
      label: 'job',
      display: 'other',
    }),
  );

  expect(visible).toBeTrue();
});

test('#isLeaseVisible hides every lease from an event’s reader', () => {
  const visible = isLeaseVisible(
    null,
    buildMockLeaseRow({
      principal: 'token:other',
      label: 'job',
      display: 'other',
    }),
  );

  expect(visible).toBeFalse();
});

test('#toLeaseSummary shows a caller its own leases and counts the others', () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }] });

  const summary = toLeaseSummary(ctx.viewAs(caller), 'dev', [
    buildMockLeaseRow({
      principal: caller.id.sub,
      label: 'job',
      display: caller.display,
    }),
    buildMockLeaseRow({
      principal: 'token:other',
      label: 'job',
      display: 'other',
    }),
    buildMockLeaseRow({
      principal: 'legacy',
      label: 'hold',
      display: 'legacy',
    }),
  ]);

  expect(summary).toStrictEqual({
    leases: [
      {
        name: 'dev',
        owner: { principal: caller.id.sub, display: caller.display, label: 'job' },
        until: null,
      },
    ],
    otherCount: 2,
  });
});

test('#toLeaseSummary counts every lease for an event’s reader', () => {
  const summary = toLeaseSummary(null, 'dev', [
    buildMockLeaseRow({
      principal: 'token:a',
      label: 'job',
      display: 'a',
    }),
  ]);

  expect(summary).toStrictEqual({ leases: [], otherCount: 1 });
});

test('#toLeaseSummary counts every lease for a caller with no stable identity', () => {
  const ctx = setupTest();

  const node = buildMockPrincipal({
    kind: 'tailnet',
    display: 'runner',
    canOwn: false,
    grants: [{ scope: 'exec', on: 'all' }],
  });

  const summary = toLeaseSummary(ctx.viewAs(node), 'dev', [
    buildMockLeaseRow({ principal: 'token:a' }),
    buildMockLeaseRow({ principal: 'legacy', label: 'hold' }),
  ]);

  expect(summary).toStrictEqual({ leases: [], otherCount: 2 });
});

test('#toLeaseSummary counts another owner’s leases for a manage caller limited to some imps', () => {
  const ctx = setupTest();

  const summary = toLeaseSummary(
    ctx.viewAs(buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev'] } }] })),
    'dev',
    [
      buildMockLeaseRow({ principal: 'token:a' }),
      buildMockLeaseRow({ principal: 'legacy', label: 'hold' }),
    ],
  );

  expect(summary).toStrictEqual({ leases: [], otherCount: 2 });
});

test('#toLeaseSummary shows every owner’s lease to a host-wide manage caller', () => {
  const ctx = setupTest();

  const summary = toLeaseSummary(ctx.viewAs(buildMockPrincipal()), 'dev', [
    buildMockLeaseRow({ principal: 'token:a', label: 'job', display: 'a' }),
    buildMockLeaseRow({ principal: 'legacy', label: 'hold', display: 'legacy' }),
  ]);

  expect(summary).toStrictEqual({
    leases: [
      { name: 'dev', owner: { principal: 'token:a', display: 'a', label: 'job' }, until: null },
      {
        name: 'dev',
        owner: { principal: 'legacy', display: 'legacy', label: 'hold' },
        until: null,
      },
    ],
    otherCount: 0,
  });
});
