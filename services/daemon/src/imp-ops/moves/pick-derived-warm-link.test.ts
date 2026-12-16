import { expect, test } from 'bun:test';
import { buildHostTapLink } from '../../host-net/leases/build-host-tap-link';
import { GUEST_LINK } from '../../host-net/leases/guest-link';
import { deriveSlotAddress, parseSubnet } from '../../host-net/net/derive-slot-address';
import { buildMockGuestLink } from '../../test-utils/vm/build-mock-guest-link';
import { pickDerivedWarmLink } from './pick-derived-warm-link';

function setupTest() {
  return {
    address: deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 0 }),
  };
}

test('#pickDerivedWarmLink answers this host’s own fixed link for a guest on the fixed link', () => {
  const ctx = setupTest();
  const named = { ...GUEST_LINK, ip6: 'fd00:aaaa::2/64' };

  expect(pickDerivedWarmLink(named, ctx.address)).toStrictEqual({ link: GUEST_LINK });
});

test('#pickDerivedWarmLink answers this host’s own tap link for a guest on the slot’s tap link', () => {
  const ctx = setupTest();
  const named = { ...buildHostTapLink(ctx.address), ip6: 'fd00:bbbb::2/128' };

  expect(pickDerivedWarmLink(named, ctx.address)).toStrictEqual({
    link: buildHostTapLink(ctx.address),
  });
});

test('#pickDerivedWarmLink answers no link for a header that names none', () => {
  const ctx = setupTest();

  expect(pickDerivedWarmLink(null, ctx.address)).toStrictEqual({ link: null });
});

test('#pickDerivedWarmLink refuses a link that is neither of the two a guest can hold', () => {
  const ctx = setupTest();
  const named = buildMockGuestLink({ ip: '172.16.0.2/30', gateway: '172.16.0.1' });

  expect(pickDerivedWarmLink(named, ctx.address)).toStrictEqual({
    refusal: expect.stringContaining('172.16.0.2/30'),
  });
});

test('#pickDerivedWarmLink refuses a link on the right addresses with another gateway MAC', () => {
  const ctx = setupTest();
  const named = { ...GUEST_LINK, gatewayMac: '06:00:0a:00:00:99' };

  expect(pickDerivedWarmLink(named, ctx.address)).toStrictEqual({
    refusal: expect.stringContaining('10.0.0.2/30'),
  });
});
