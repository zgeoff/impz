import { expect, test } from 'bun:test';
import { deriveSlotAddress, parseSubnet } from '../../core/drivers/network/derive-slot-address';
import { buildMockGuestLink } from '../../test-utils/vm/build-mock-guest-link';
import { pickWakeLink } from './pick-wake-link';

test('#pickWakeLink keeps the link of the lease', () => {
  const address = deriveSlotAddress(1, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });
  const link = buildMockGuestLink({ ip: '10.66.0.6/30' });

  expect(pickWakeLink({ link }, buildMockGuestLink({ ip: '10.0.0.2/30' }), address)).toStrictEqual(
    link,
  );
});

test('#pickWakeLink reads the stored link of an imp with no lease', () => {
  const address = deriveSlotAddress(1, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });
  const stored = buildMockGuestLink({ ip: '10.0.0.2/30' });

  expect(pickWakeLink(null, stored, address)).toStrictEqual(stored);
});

test('#pickWakeLink falls back to the host tap link of an imp from before leases', () => {
  const address = deriveSlotAddress(1, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(pickWakeLink(null, null, address)).toStrictEqual({
    ip: '10.66.0.6/30',
    gateway: '10.66.0.5',
    mac: '06:00:0a:42:00:06',
    gatewayMac: '06:01:0a:42:00:05',
    ip6: null,
    gateway6: null,
  });
});
