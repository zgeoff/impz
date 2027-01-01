import { expect, test } from 'bun:test';
import { parseSubnet } from './core/drivers/network/derive-slot-address';
import { isTailnetOverlap } from './is-tailnet-overlap';

test.each([
  ['100.64.0.0/16', true],
  ['100.0.0.0/8', true],
  ['100.127.255.252/30', true],
  ['100.128.0.0/16', false],
  ['10.66.0.0/16', false],
])('#isTailnetOverlap reads %s as overlapping the tailnet range: %p', (cidr, overlaps) => {
  expect(isTailnetOverlap(parseSubnet(cidr))).toBe(overlaps);
});
