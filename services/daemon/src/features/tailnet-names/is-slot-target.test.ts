import { expect, test } from 'bun:test';
import { parseSubnet } from '../../host-net/net/derive-slot-address';
import { isSlotTarget } from './is-slot-target';

test.each([
  ['the first slot’s port', 'http://127.0.0.1:20000', true],
  ['the last slot’s port', 'http://127.0.0.1:20003', true],
  ['a port past the last slot', 'http://127.0.0.1:20004', false],
  ['a port below the first slot', 'http://127.0.0.1:19999', false],
  ['a unix socket', 'unix:/var/lib/imp/tailnet-names/sockets/a.sock', false],
  ['another host', 'http://10.0.0.1:20000', false],
  ['a path on a slot port', 'http://127.0.0.1:20000/app', false],
])('#isSlotTarget reads %s as %p', (_label, target, expected) => {
  expect(isSlotTarget(target, { subnet: parseSubnet('10.0.0.0/28'), portBase: 20_000 })).toBe(
    expected,
  );
});
