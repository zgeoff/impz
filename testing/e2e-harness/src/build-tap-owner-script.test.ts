import { expect, test } from 'bun:test';
import { buildTapOwnerScript } from './build-tap-owner-script';

test('#buildTapOwnerScript reads tap0 in the slot’s namespace, and the host tap when there is none', () => {
  const script = buildTapOwnerScript(7);

  expect(script).toInclude("grep -E '^imp-.*-7$'");
  expect(script).toInclude('ip netns exec "$netns" cat /sys/class/net/tap0/owner');
  expect(script).toInclude('cat /sys/class/net/imp7/owner');
});
