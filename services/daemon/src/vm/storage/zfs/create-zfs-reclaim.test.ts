import { expect, mock, test } from 'bun:test';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createZfsReclaim } from './create-zfs-reclaim';
import { createZfsCommands, parseZfsList } from './zfs-commands';

test('it stops a reclaim pass after 1000 steps and logs it', async () => {
  const reclaim = createZfsReclaim({
    zfs: createZfsCommands(() => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })),
    datasets: { staging: 'tank/imp/staging', retired: 'tank/imp/retired' },
    runSerial: (task) => task(),
    listAll: () => Promise.resolve([]),
    isKernelOopsed: () => false,
  });

  const runStep = mock(() => Promise.resolve(false));
  const lines = captureImpdLogs();

  await reclaim.runReclaim(runStep);

  expect(runStep).toHaveBeenCalledTimes(1000);
  expect(lines).toStrictEqual(['INFO impd.zfs reclaim stopped after 1000 steps']);
});

test.each([
  {
    name: 'promotes a retired clone before it destroys either dataset',
    rows: [
      ['tank/imp/retired/a', 'filesystem', '-', '-'],
      ['tank/imp/retired/a@base', 'snapshot', '-', 'on'],
      ['tank/imp/retired/b', 'filesystem', 'tank/imp/retired/a@base', '-'],
    ],
    command: 'zfs promote tank/imp/retired/b',
  },
  {
    name: 'promotes a live clone before it destroys a newer retired dataset',
    rows: [
      ['tank/imp/retired/a', 'filesystem', '-', '-'],
      ['tank/imp/retired/a@base', 'snapshot', '-', 'on'],
      ['tank/imp/disks/live', 'filesystem', 'tank/imp/retired/a@base', '-'],
      ['tank/imp/retired/b', 'filesystem', '-', '-'],
    ],
    command: 'zfs promote tank/imp/disks/live',
  },
  {
    name: 'promotes the clone of a dataset inside a retired one',
    rows: [
      ['tank/imp/retired/a', 'filesystem', '-', '-'],
      ['tank/imp/retired/a@base', 'snapshot', '-', 'off'],
      ['tank/imp/retired/a/child', 'filesystem', '-', '-'],
      ['tank/imp/retired/a/child@base', 'snapshot', '-', 'on'],
      ['tank/imp/disks/live', 'filesystem', 'tank/imp/retired/a/child@base', '-'],
    ],
    command: 'zfs promote tank/imp/disks/live',
  },
])('it $name', async (row) => {
  const entries = parseZfsList(row.rows.map((cells) => cells.join('\t')).join('\n'));
  const commands: string[] = [];

  const zfs = createZfsCommands((argv) => {
    commands.push(argv.join(' '));

    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  });

  const reclaim = createZfsReclaim({
    zfs: {
      ...zfs,
      listIfPresent: (root) =>
        Promise.resolve(entries.filter((entry) => entry.name.startsWith(`${root}/`))),
    },
    datasets: { staging: 'tank/imp/staging', retired: 'tank/imp/retired' },
    runSerial: (task) => task(),
    listAll: () => Promise.resolve(entries),
    isKernelOopsed: () => false,
  });

  await reclaim.runReclaimStep();

  expect(commands).toStrictEqual([row.command]);
});
