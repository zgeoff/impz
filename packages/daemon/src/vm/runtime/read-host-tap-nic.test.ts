import { expect, test } from 'bun:test';
import { deriveSlotAddress, parseSubnet } from '../../host-net/net/derive-slot-address';
import { readHostTapNic } from './read-host-tap-nic';

test('#readHostTapNic names the host tap of the slot and no namespace', async () => {
  const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };
  const readNic = readHostTapNic((slot) => deriveSlotAddress(slot, plan));

  const nic = await readNic(3);

  expect(nic).toStrictEqual({ tap: 'imp3', netns: null });
});
