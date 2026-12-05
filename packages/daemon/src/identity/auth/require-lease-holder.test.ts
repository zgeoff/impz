import { expect, test } from 'bun:test';
import { ImpdError } from '../../platform/errors/impd-error';
import { LeasedError } from '../../platform/errors/leased-error';
import { buildMockImpAttributes } from '../../test-utils/identity/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockLeaseRecord } from '../../test-utils/imps/build-mock-lease-record';
import { buildRamBudgetError } from '../../vm/imps-contract/ram-budget-error';
import {
  isLeaseVisible,
  requireLeaseHolder,
  toApiLease,
  toCallerError,
  toLeaseSummary,
} from './require-lease-holder';

function setupTest() {
  return {
    viewAs: (principal: ReturnType<typeof buildMockPrincipal>) => ({
      principal,
      nowMs: 1_000_000,
    }),
  };
}

test('#requireLeaseHolder names the principal’s ID and display as the lease owner', () => {
  const principal = buildMockPrincipal({ id: { iss: 'host:h', sub: 'token:t1' }, display: 'ci' });

  expect(requireLeaseHolder(principal)).toStrictEqual({ principal: 'token:t1', display: 'ci' });
});

test('#requireLeaseHolder shows a tailnet user’s node name as the lease owner, not the login', () => {
  const principal = buildMockPrincipal({
    kind: 'tailnet',
    id: { iss: 'host:h', sub: 'tailnet-user:alice@example.com' },
    display: 'alice@example.com',
    leaseDisplay: 'laptop',
  });

  expect(requireLeaseHolder(principal)).toStrictEqual({
    principal: 'tailnet-user:alice@example.com',
    display: 'laptop',
  });
});

test('#requireLeaseHolder refuses a principal with no stable identity', () => {
  const node = buildMockPrincipal({ kind: 'tailnet', display: 'runner', canOwn: false });

  expect(() => requireLeaseHolder(node)).toThrow(
    expect.objectContaining({
      code: 'FORBIDDEN',
      message: 'tailnet runner has no stable identity, so it cannot hold a lease; use a token',
    }),
  );
});

test('#toApiLease gives a lease record as the API shows it', () => {
  const until = new Date(1_800_000_060_000);

  const lease = toApiLease(
    'dev',
    buildMockLeaseRecord({
      principal: 'token:a',
      label: 'job',
      display: 'ci',
      until,
    }),
  );

  expect(lease).toStrictEqual({
    name: 'dev',
    owner: { principal: 'token:a', display: 'ci', label: 'job' },
    until,
  });
});

test('#isLeaseVisible shows a caller its own lease', () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }] });

  const visible = isLeaseVisible(
    ctx.viewAs(caller),
    buildMockLeaseRecord({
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
    buildMockLeaseRecord({ principal: 'key:SHA256:abc', label: 'job' }),
  );

  expect(visible).toBeTrue();
});

test('#isLeaseVisible hides another owner’s lease from an exec caller', () => {
  const ctx = setupTest();

  const visible = isLeaseVisible(
    ctx.viewAs(buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }] })),
    buildMockLeaseRecord({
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
    buildMockLeaseRecord({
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
    buildMockLeaseRecord({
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
    buildMockLeaseRecord({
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
    buildMockLeaseRecord({
      principal: caller.id.sub,
      label: 'job',
      display: caller.display,
    }),
    buildMockLeaseRecord({
      principal: 'token:other',
      label: 'job',
      display: 'other',
    }),
    buildMockLeaseRecord({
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
    buildMockLeaseRecord({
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
    buildMockLeaseRecord({ principal: 'token:a' }),
    buildMockLeaseRecord({ principal: 'legacy', label: 'hold' }),
  ]);

  expect(summary).toStrictEqual({ leases: [], otherCount: 2 });
});

test('#toLeaseSummary counts another owner’s leases for a manage caller limited to some imps', () => {
  const ctx = setupTest();

  const summary = toLeaseSummary(
    ctx.viewAs(buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev'] } }] })),
    'dev',
    [
      buildMockLeaseRecord({ principal: 'token:a' }),
      buildMockLeaseRecord({ principal: 'legacy', label: 'hold' }),
    ],
  );

  expect(summary).toStrictEqual({ leases: [], otherCount: 2 });
});

test('#toLeaseSummary shows every owner’s lease to a host-wide manage caller', () => {
  const ctx = setupTest();

  const summary = toLeaseSummary(ctx.viewAs(buildMockPrincipal()), 'dev', [
    buildMockLeaseRecord({ principal: 'token:a', label: 'job', display: 'a' }),
    buildMockLeaseRecord({ principal: 'legacy', label: 'hold', display: 'legacy' }),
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

test('#toCallerError gives an event’s reader a LEASED error with counts only', () => {
  const error = new LeasedError('dev', [
    buildMockLeaseRecord({
      principal: 'token:a',
      label: 'job',
      display: 'a',
    }),
  ]);

  expect(toCallerError(error, null)).toMatchObject({
    code: 'LEASED',
    status: 409,
    data: { leases: [], otherCount: 1 },
  });
});

test('#toCallerError adds the caller’s own leases to a LEASED error that left impd as counts', () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }] });

  const error = new LeasedError('dev', [
    buildMockLeaseRecord({
      principal: caller.id.sub,
      label: 'job',
      display: caller.display,
    }),
    buildMockLeaseRecord({
      principal: 'token:other',
      label: 'job',
      display: 'other',
    }),
  ]);

  const shown = toCallerError(error, ctx.viewAs(caller));

  expect(error.data).toStrictEqual({ leases: [], otherCount: 2 });
  expect(shown).toBeInstanceOf(ImpdError);

  expect(shown).toMatchObject({
    code: 'LEASED',
    status: 409,
    message: error.message,
    data: {
      leases: [
        {
          name: 'dev',
          owner: { principal: caller.id.sub, display: caller.display, label: 'job' },
          until: null,
        },
      ],
      otherCount: 1,
    },
  });
});

test('#toCallerError shows a caller the protected imps it may manage, and counts the rest', () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });

  const error = buildRamBudgetError({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    protected: [
      {
        name: 'dev-a',
        ramMib: 1024,
        leased: true,
        busy: false,
        attributes: buildMockImpAttributes({ name: 'dev-a' }),
      },
      {
        name: 'prod',
        ramMib: 2048,
        leased: false,
        busy: true,
        attributes: buildMockImpAttributes({ name: 'prod' }),
      },
    ],
  });

  expect(toCallerError(error, ctx.viewAs(caller))).toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: {
      neededMib: 416,
      protected: [{ name: 'dev-a', ramMib: 1024, leased: true, busy: false }],
      protectedHidden: 1,
    },
  });
});

test('#toCallerError hides every protected imp from a caller that may only read them', () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  const error = buildRamBudgetError({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    protected: [
      {
        name: 'dev-a',
        ramMib: 1024,
        leased: true,
        busy: false,
        attributes: buildMockImpAttributes({ name: 'dev-a' }),
      },
    ],
  });

  expect(toCallerError(error, ctx.viewAs(caller))).toMatchObject({
    data: { protected: [], protectedHidden: 1 },
  });
});

test('#toCallerError hides every protected imp from an event’s reader', () => {
  const error = buildRamBudgetError({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    protected: [
      {
        name: 'dev-a',
        ramMib: 1024,
        leased: true,
        busy: false,
        attributes: buildMockImpAttributes({ name: 'dev-a' }),
      },
    ],
  });

  expect(toCallerError(error, null)).toMatchObject({
    data: { protected: [], protectedHidden: 1 },
  });
});

test('#toCallerError passes an error with nothing to hide as it is', () => {
  const ctx = setupTest();

  const error = new Error('boom');

  const viewer = ctx.viewAs(buildMockPrincipal());

  expect(toCallerError(error, viewer)).toBe(error);
});
