import { expect, test } from 'bun:test';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { buildStubGuestMemory } from './build-stub-guest-memory';

test('it reports a default guest with nothing plugged and no swap-in', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'));

  const memory = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  expect(memory).toStrictEqual({
    pluggedMib: 0,
    requestedMib: 0,
    totalMib: 512,
    availableMib: 212,
    swapInMib: 0,
  });
});

test('it finds a plug done on the next read', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'));

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 256);

  const memory = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  expect(memory.pluggedMib).toBe(256);
});

test('it finds an unplug stopped at the floor', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), {
    pluggedMib: 1024,
    requestedMib: 1024,
    unplugFloorMib: 768,
  });

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 496);

  const memory = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  expect(memory.pluggedMib).toBe(768);
});

test('it reports stale statistics beside a plug that is done', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), {
    usedMib: 490,
    staleStats: { totalMib: 512, availableMib: 22 },
  });

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 256);

  const memory = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  expect(memory).toStrictEqual({
    pluggedMib: 256,
    requestedMib: 256,
    totalMib: 512,
    availableMib: 22,
    swapInMib: 0,
  });
});

test('it leaves a slow guest where it was', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), { isSlow: true });

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 256);

  const memory = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  expect(memory.pluggedMib).toBe(0);
});

test('it finds the scripted plugged sizes on the next reads, in order', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), {
    pluggedMib: 64,
    requestedMib: 256,
    pluggedOnReads: [128, 256],
  });

  const first = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));
  const second = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  expect(first.pluggedMib).toBe(128);
  expect(second.pluggedMib).toBe(256);
});

test('it moves the guest as usual once the scripted reads run out', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), {
    pluggedMib: 64,
    requestedMib: 256,
    pluggedOnReads: [128],
  });

  await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  const memory = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  expect(memory.pluggedMib).toBe(256);
});

test('it rejects a request whose answer it loses as the runner does a timeout', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), { isAnswerLost: true });

  await expect(
    stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 256),
  ).rejects.toThrowWithMessage(
    Error,
    'firecracker PATCH /hotplug/memory: no answer within 1000 ms',
  );
});

test('it applies a request whose answer it loses', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), { isAnswerLost: true });

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 256).catch(() => {});

  const memory = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  expect(memory.requestedMib).toBe(256);
});

test('it rejects the set number of reads after a request as the runner does a timeout', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), { lostReadsAfterRequest: 1 });

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 256);

  await expect(
    stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev')),
  ).rejects.toThrowWithMessage(Error, 'firecracker GET /hotplug/memory: no answer within 1000 ms');
});

test('it answers reads again once the lost ones are past', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), { lostReadsAfterRequest: 1 });

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 256);
  await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev')).catch(() => {});

  const memory = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));

  expect(memory.pluggedMib).toBe(256);
});

test('it records each requested size', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'));

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 256);
  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 0);

  expect(stub.requests).toStrictEqual([256, 0]);
});

test('it keeps each guest apart', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'));
  stub.addGuest(buildFirecrackerHandle('v_other'), { pluggedMib: 128, requestedMib: 128 });

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 256);

  const memory = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_other'));

  expect(memory.pluggedMib).toBe(128);
});

test('it rejects a read of a VM it does not hold', async () => {
  const stub = buildStubGuestMemory();

  await expect(
    stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_gone')),
  ).rejects.toThrowWithMessage(Error, 'no such VM');
});

test('it rejects a request to a VM it does not hold', async () => {
  const stub = buildStubGuestMemory();

  await expect(
    stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_gone'), 256),
  ).rejects.toThrowWithMessage(Error, 'no such VM');
});

test('it takes a request for the whole region', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), { regionMib: 512 });

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 512);

  expect(stub.requests).toStrictEqual([512]);
});

test.each([
  ['part of a block', 255],
  ['past the region', 514],
  ['below nothing', -2],
])('it refuses a request for %s as Firecracker does', async (_label, mib) => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), { regionMib: 512 });

  await expect(
    stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), mib),
  ).rejects.toThrowWithMessage(
    Error,
    `firecracker PATCH /hotplug/memory: 400 requested size ${String(mib)} MiB is not whole blocks within the region`,
  );
});

test('it records no request it refused', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), { regionMib: 512 });

  await stub.hotplug.requestPluggedMib(buildFirecrackerHandle('v_dev'), 255).catch(() => {});

  expect(stub.requests).toStrictEqual([]);
});

test('it reports the swap figures of a guest that sends them, and none of a guest that sends none', async () => {
  const stub = buildStubGuestMemory();

  stub.addGuest(buildFirecrackerHandle('v_dev'), { swap: { majorFaults: 7 } });
  stub.addGuest(buildFirecrackerHandle('v_bare'), { swap: null });

  const swapping = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_dev'));
  const bare = await stub.hotplug.readGuestMemory(buildFirecrackerHandle('v_bare'));

  expect([
    swapping.swapInMib,
    swapping.majorFaults,
    bare.swapInMib,
    bare.majorFaults,
  ]).toStrictEqual([undefined, 7, undefined, undefined]);
});
