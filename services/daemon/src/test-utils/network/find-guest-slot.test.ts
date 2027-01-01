import { expect, test } from 'bun:test';
import { parseSubnet } from '../../core/drivers/network/derive-slot-address';
import { findGuestSlot } from './find-guest-slot';

test.each([
  ['10.66.0.2', 0],
  ['::ffff:10.66.1.6', 65],
])('it finds the slot whose guest address is %s', (address, slot) => {
  expect(findGuestSlot(address, parseSubnet('10.66.0.0/16'))).toBe(slot);
});

test.each([
  ['10.66.0.1', "a slot's host end"],
  ['10.66.0.3', "a slot's broadcast address"],
  ['10.67.0.2', 'an address outside the subnet'],
  ['example.com', 'a name'],
])('it finds no slot for %s, %s', (address) => {
  expect(findGuestSlot(address, parseSubnet('10.66.0.0/16'))).toBeNull();
});
