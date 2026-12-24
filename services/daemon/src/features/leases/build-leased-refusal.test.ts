import { expect, test } from 'bun:test';
import { toCaller } from '../../identity/auth/to-caller';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildLeasedRefusal } from './build-leased-refusal';
import { buildMockLeaseRow } from './test-utils/build-mock-lease-row';

test('it counts the leases for nobody in particular and names no owner', () => {
  const refused = buildLeasedRefusal({ name: 'dev' }, [
    buildMockLeaseRow({ principal: 'token:a' }),
    buildMockLeaseRow({ principal: 'token:b' }),
  ]);

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'LEASED',
    message: 'imp dev has 2 lease(s); force ends them',
    data: { leases: [], otherCount: 2 },
    showTo: expect.any(Function),
  });
});

test('it shows a caller the text and its own leases', () => {
  const principal = buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }] });

  const refused = buildLeasedRefusal({ name: 'dev' }, [
    buildMockLeaseRow({ principal: principal.id.sub, display: 'ci', label: 'job' }),
    buildMockLeaseRow({ principal: 'token:other' }),
  ]);

  expect(refused.showTo?.(toCaller(principal, 1_000_000))).toStrictEqual({
    message: 'imp dev has 2 lease(s); force ends them',
    data: {
      leases: [
        {
          name: 'dev',
          owner: { principal: principal.id.sub, display: 'ci', label: 'job' },
          until: null,
        },
      ],
      otherCount: 1,
    },
  });
});
