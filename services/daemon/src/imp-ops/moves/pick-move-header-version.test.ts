import { expect, test } from 'bun:test';
import { buildHostTapLink } from '../../host-net/leases/build-host-tap-link';
import { GUEST_LINK } from '../../host-net/leases/guest-link';
import { deriveSlotAddress, parseSubnet } from '../../host-net/net/derive-slot-address';
import { pickMoveHeaderVersion } from './pick-move-header-version';

test('#pickMoveHeaderVersion gives version 1 to a guest with no stored link', () => {
  const address = deriveSlotAddress(1, {
    subnet: parseSubnet('10.66.0.0/16'),
    portBase: 0,
    prefix6: null,
  });

  expect(pickMoveHeaderVersion(null, buildHostTapLink(address))).toBe(1);
});

test('#pickMoveHeaderVersion gives version 1 to a guest on the slot host tap link', () => {
  const address = deriveSlotAddress(1, {
    subnet: parseSubnet('10.66.0.0/16'),
    portBase: 0,
    prefix6: null,
  });

  const link = { ...buildHostTapLink(address), ip6: 'fd00::6/128' };

  expect(pickMoveHeaderVersion(link, buildHostTapLink(address))).toBe(1);
});

test('#pickMoveHeaderVersion gives version 2 to a guest on the fixed inside link', () => {
  const address = deriveSlotAddress(1, {
    subnet: parseSubnet('10.66.0.0/16'),
    portBase: 0,
    prefix6: null,
  });

  expect(pickMoveHeaderVersion(GUEST_LINK, buildHostTapLink(address))).toBe(2);
});
