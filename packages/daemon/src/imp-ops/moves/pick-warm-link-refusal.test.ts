import { expect, test } from 'bun:test';
import { buildMockGuestLink } from '../../test-utils/vm/build-mock-guest-link';
import { pickWarmLinkRefusal } from './pick-warm-link-refusal';

test('#pickWarmLinkRefusal refuses a guest on the fixed link when the target has no namespaces', () => {
  const hostTap = buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' });

  expect(pickWarmLinkRefusal(buildMockGuestLink(), false, hostTap)).toBe(
    'its guest is on the link 10.0.0.2/30, which needs network namespaces; set IMP_GUEST_NETNS on this host',
  );
});

test.each([
  { name: 'the fixed link, namespaces on', link: buildMockGuestLink(), isOn: true },
  {
    name: 'the target host tap link, namespaces off',
    link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    isOn: false,
  },
  { name: 'no link, namespaces off', link: null, isOn: false },
] as const)('#pickWarmLinkRefusal accepts $name', (row) => {
  const hostTap = buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' });

  expect(pickWarmLinkRefusal(row.link, row.isOn, hostTap)).toBeNull();
});
