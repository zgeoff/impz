import { expect, test } from 'bun:test';
import { buildHostFault } from './build-host-fault';

test('it reports a fault from the same host boot only after a VM is affected', () => {
  const fault = buildHostFault();
  const watch = fault.watch;
  const before = [watch.readFlag(), watch.isOopsed(), watch.readOopsSeenAt(true)];

  fault.owners.add('v_orchard');

  expect({
    before,
    flag: watch.readFlag(),
    faulted: watch.isOopsed(),
    boot: watch.readCurrentBootId(),
    seen: watch.readOopsSeenAt(true),
    newFault: watch.readOopsSeenAt(),
    owners: watch.readOopsOwners(() => []),
  }).toStrictEqual({
    before: ['clear', false, null],
    flag: 'set',
    faulted: true,
    boot: fault.bootID,
    seen: Date.UTC(2026, 0, 1, 1),
    newFault: null,
    owners: new Set(['v_orchard']),
  });
});
