import { expect, mock, test } from 'bun:test';
import type { ImpState } from '@impz/api';
import { countBootStatuses } from './count-boot-statuses';
import type { BootStatus } from './types';

test('it counts each sleeping imp with a reason as a cold boot, and the old parts of the rest', async () => {
  const counts = await countBootStatuses<{ state: ImpState; status: BootStatus }>(
    [
      { state: 'sleeping', status: { coldBootReason: 'firecrackerVersion changed' } },
      { state: 'sleeping', status: { coldBootReason: 'no snapshot it can load' } },
      { state: 'sleeping', status: { outdated: ['agent', 'kernel'] } },
      { state: 'sleeping', status: {} },
    ],
    (imp) => Promise.resolve(imp.status),
  );

  expect(counts).toStrictEqual({
    coldBoots: 2,
    outdated: { firecracker: 0, kernel: 1, agent: 1 },
  });
});

test('it counts a running imp on an older firecracker or with no identity as a cold boot', async () => {
  const counts = await countBootStatuses<{ state: ImpState; status: BootStatus }>(
    [
      { state: 'running', status: { outdated: ['firecracker'] } },
      { state: 'running', status: { outdated: ['impd'] } },
      { state: 'running', status: { outdated: ['agent'] } },
      { state: 'running', status: { outdated: ['kernel', 'agent'] } },
    ],
    (imp) => Promise.resolve(imp.status),
  );

  expect(counts).toStrictEqual({
    coldBoots: 2,
    outdated: { firecracker: 1, kernel: 1, agent: 2 },
  });
});

test('it does not count a running imp again for the reason its last boot was cold', async () => {
  const counts = await countBootStatuses<{ state: ImpState; status: BootStatus }>(
    [{ state: 'running', status: { coldBootReason: 'its agent drive d1d1d1d1d1d1 is gone' } }],
    (imp) => Promise.resolve(imp.status),
  );

  expect(counts).toStrictEqual({
    coldBoots: 0,
    outdated: { firecracker: 0, kernel: 0, agent: 0 },
  });
});

test('it counts the imps without IPv6 apart from the outdated parts', async () => {
  const counts = await countBootStatuses<{ state: ImpState; status: BootStatus }>(
    [
      { state: 'running', status: { outdated: ['ipv6'] } },
      { state: 'sleeping', status: { outdated: ['agent', 'ipv6'] } },
    ],
    (imp) => Promise.resolve(imp.status),
  );

  expect(counts).toStrictEqual({
    coldBoots: 0,
    outdated: { firecracker: 0, kernel: 0, agent: 1, ipv6: 2 },
  });
});

test('it never reads a stopped, failed or creating imp', async () => {
  const imps = [
    { state: 'stopped', status: { coldBootReason: 'no snapshot it can load' } },
    { state: 'error', status: { coldBootReason: 'no snapshot it can load' } },
    { state: 'creating', status: { outdated: ['firecracker'] } },
  ] as const;

  const read = mock((imp: (typeof imps)[number]) => Promise.resolve(imp.status));

  await countBootStatuses(imps, read);

  expect(read).not.toHaveBeenCalled();
});

test('it counts nothing for stopped, failed or creating imps', async () => {
  const counts = await countBootStatuses<{ state: ImpState; status: BootStatus }>(
    [
      { state: 'stopped', status: { coldBootReason: 'no snapshot it can load' } },
      { state: 'error', status: { coldBootReason: 'no snapshot it can load' } },
      { state: 'creating', status: { outdated: ['firecracker'] } },
    ],
    (imp) => Promise.resolve(imp.status),
  );

  expect(counts).toStrictEqual({
    coldBoots: 0,
    outdated: { firecracker: 0, kernel: 0, agent: 0 },
  });
});

test('it starts each eligible read before waiting for the first one', async () => {
  const gate = Promise.withResolvers<BootStatus>();
  const launched: string[] = [];

  const batch = countBootStatuses([{ state: 'sleeping' }, { state: 'running' }], (imp) => {
    launched.push(imp.state);

    return gate.promise;
  });

  const started = [...launched];

  gate.resolve({});

  await batch;

  expect(started).toStrictEqual(['sleeping', 'running']);
});
