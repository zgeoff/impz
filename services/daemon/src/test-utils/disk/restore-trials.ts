import type { RestoreTrial } from './types';

const beforeHalt = [...commits(1, 4), ...edges('stageDisk')];
const beforeSwap = [...commits(1, 6), ...edges('stageDisk')];
const duringHalt = [...commits(5, 7), ...edges('stopVm', 'stopGroup'), 'stop'];

const throughSwap = [
  ...beforeHalt,
  ...duringHalt,
  ...edges('swapDisk'),
  'retired',
  ...commits(8, 11),
  'before bootVM',
];

const afterLaunch = ['boot', 'after launch'];
const configuring = [...edges('configureBoot', 'resume', 'waitForGuest'), 'guestResume'];

const cleanup = [
  'after bootVM',
  ...edges('dropStage', 'clearMemory'),
  'memory removed before dropStage',
];

const beforeLaunch = [...commits(13, 14), 'before launch'];

const trials: readonly RestoreTrial[] = [
  ...cases(['before queue', ...edges('preflight')], {
    variant: 'normal',
    state: 'stopped',
    child: 'none',
  }),
  ...cases(throughSwap, { variant: 'normal', state: 'running' }),
  { cut: 'commit 12', variant: 'normal', state: 'stopped', child: 'failed', attempts: 0 },
  ...cases(beforeLaunch, { variant: 'normal', state: 'error', child: 'failed', attempts: 0 }),
  ...cases([...afterLaunch, ...commits(15, 17), ...configuring], {
    variant: 'normal',
    state: 'error',
    child: 'failed',
  }),
  ...cases([...commits(18, 22), ...cleanup, ...edges('probeVm')], {
    variant: 'normal',
    state: 'error',
  }),
  { cut: 'commit 23', variant: 'normal', state: 'stopped', terminal: true },

  ...cases(beforeHalt, { variant: 'cancel', state: 'running', child: 'none', survive: true }),
  ...cases(duringHalt, { variant: 'cancel', state: 'running' }),
  ...cases(duringHalt, { variant: 'cancel', state: 'error', child: 'failed', failBoot: true }),
  ...cases([...throughSwap, ...commits(15, 20), ...afterLaunch, ...cleanup], {
    variant: 'fail',
    state: 'error',
    child: 'failed',
    failBoot: true,
  }),
  ...cases(beforeLaunch, {
    variant: 'fail',
    state: 'error',
    child: 'failed',
    attempts: 0,
    failBoot: true,
  }),
  {
    cut: 'commit 12',
    variant: 'fail',
    state: 'stopped',
    child: 'failed',
    attempts: 0,
    failBoot: true,
  },
  {
    cut: 'commit 21',
    variant: 'fail',
    state: 'error',
    child: 'failed',
    failBoot: true,
    terminal: true,
  },

  ...cases([...commits(5, 8), ...edges('isMemoryUsed', 'markMemoryUsed')], {
    variant: 'sleep',
    state: 'running',
  }),
  { cut: 'commit 23', variant: 'sleep', state: 'stopped', terminal: true },
  ...cases(edges('swapDisk', 'dropStage', 'clearMemory'), {
    variant: 'stop',
    state: 'stopped',
    child: 'none',
  }),
  ...cases([...edges('clearMemoryMark', 'dropStage'), ...commits(9, 11)], {
    variant: 'lost',
    state: 'sleeping',
    child: 'none',
  }),
  { cut: 'commit 12', variant: 'lost', state: 'sleeping', child: 'none', terminal: true },
  { cut: 'after swapDisk', variant: 'running-loss', state: 'running' },
  {
    cut: 'after dropStage',
    variant: 'stage-failure',
    state: 'running',
    survive: true,
    child: 'none',
  },
  { cut: 'after swapDisk', variant: 'refused', state: 'stopped', child: 'none' },
  { cut: 'after swapDisk', variant: 'cleanup', state: 'running' },
  { cut: 'before swapDisk', variant: 'parked', state: 'running' },
  { cut: 'retired', variant: 'confirmed', state: 'running' },
  { cut: 'retired', variant: 'reset', second: 'after swapDisk', state: 'running' },
  ...recover(
    'after stageDisk',
    [
      ...commits(4, 11),
      'vmState',
      'agentReady',
      ...edges('stageDisk', 'stopVm', 'stopGroup'),
      'stop',
      'before swapDisk',
    ],
    { variant: 'normal', state: 'running' },
  ),

  ...recover('after stageDisk', [...edges('isMemoryUsed', 'markMemoryUsed')], {
    variant: 'sleep',
    state: 'running',
  }),
  ...recover('after swapDisk', [...commits(3, 7), ...edges('swapDisk')], {
    variant: 'normal',
    state: 'running',
  }),
  ...recover('after swapDisk', ['commit 8'], {
    variant: 'normal',
    state: 'stopped',
    child: 'failed',
    attempts: 0,
  }),
  ...recover('after swapDisk', [...commits(9, 10), 'before launch'], {
    variant: 'normal',
    state: 'error',
    child: 'failed',
    attempts: 0,
  }),
  ...recover('after swapDisk', [...commits(11, 13), ...afterLaunch, ...configuring], {
    variant: 'normal',
    state: 'error',
    child: 'failed',
  }),
  ...recover(
    'after swapDisk',
    [
      ...commits(14, 18),
      ...edges('dropStage', 'probeVm', 'clearMemory'),
      'memory removed before dropStage',
    ],
    {
      variant: 'normal',
      state: 'error',
    },
  ),
  {
    cut: 'after swapDisk',
    second: 'commit 19',
    variant: 'normal',
    state: 'stopped',
    terminal: true,
  },
  ...recover('after swapDisk', [...commits(11, 16), 'after launch'], {
    variant: 'fail',
    state: 'error',
    child: 'failed',
    failBoot: true,
  }),
  {
    cut: 'after swapDisk',
    variant: 'fail',
    second: 'commit 17',
    failBoot: true,
    state: 'error',
    child: 'failed',
    terminal: true,
  },
  {
    cut: 'after launch',
    variant: 'normal',
    second: 'commit 12',
    state: 'error',
    child: 'failed',
    terminal: true,
  },
  ...recover('after launch', commits(3, 11), {
    variant: 'normal',
    state: 'error',
    child: 'failed',
  }),

  ...recover('commit 7', commits(3, 6), { variant: 'cancel', state: 'running' }),
  ...recover('commit 7', ['commit 7'], {
    variant: 'cancel',
    state: 'stopped',
    child: 'failed',
    attempts: 0,
  }),
  ...recover('commit 7', [...commits(8, 9), 'before launch'], {
    variant: 'cancel',
    state: 'error',
    child: 'failed',
    attempts: 0,
  }),
  ...recover('commit 7', [...commits(10, 12), ...afterLaunch, ...configuring], {
    variant: 'cancel',
    state: 'error',
    child: 'failed',
  }),
  ...recover('commit 7', commits(13, 14), { variant: 'cancel', state: 'error' }),
  ...recover('commit 7', [...commits(15, 16), ...edges('dropStage')], {
    variant: 'cancel',
    state: 'stopped',
  }),
  ...recover('commit 7', [...commits(10, 14), 'after launch'], {
    variant: 'cancel',
    state: 'error',
    child: 'failed',
    failBoot: true,
  }),
  {
    cut: 'commit 7',
    second: 'commit 15',
    variant: 'cancel',
    state: 'error',
    child: 'failed',
    failBoot: true,
    terminal: true,
  },
  { cut: 'commit 7', second: 'commit 17', variant: 'cancel', state: 'stopped', terminal: true },
  ...recover('after swapDisk', commits(1, 2), { variant: 'normal', state: 'running' }),

  ...cases(beforeSwap, { variant: 'cancel-sleep', state: 'sleeping', child: 'none' }),
  ...cases(beforeSwap, { variant: 'cancel-stop', state: 'stopped', child: 'none' }),
  ...recover('commit 6', [...commits(1, 7), ...edges('dropStage')], {
    variant: 'cancel-sleep',
    state: 'sleeping',
    child: 'none',
  }),
  ...recover('commit 6', [...commits(1, 7), ...edges('dropStage')], {
    variant: 'cancel-stop',
    state: 'stopped',
    child: 'none',
  }),
  {
    cut: 'commit 6',
    second: 'commit 8',
    variant: 'cancel-sleep',
    state: 'sleeping',
    child: 'none',
    terminal: true,
  },
  {
    cut: 'commit 6',
    second: 'commit 8',
    variant: 'cancel-stop',
    state: 'stopped',
    child: 'none',
    terminal: true,
  },
];

export const RESTORE_TRIALS = trials.map((trial) => {
  const failure = trial.failBoot === true ? ' with boot failure' : '';
  const second = trial.second === undefined ? '' : ` then ${trial.second}`;

  return { trial, description: `${trial.variant}${failure} at ${trial.cut}${second}` };
});

export const ZFS_RESTORE_SHARDS = ['1', '2', '3'];

export function pickZfsRestoreTrials(shard: string | undefined) {
  if (shard === undefined || shard === '') {
    return RESTORE_TRIALS;
  }

  const shards = ZFS_RESTORE_SHARDS;
  const index = shards.indexOf(shard);

  if (index === -1) {
    throw new Error(`Unknown ZFS restore shard ${shard}`);
  }

  return RESTORE_TRIALS.filter((_, position) => position % shards.length === index);
}

function cases(cuts: readonly string[], withOutcome: Omit<RestoreTrial, 'cut'>): RestoreTrial[] {
  return cuts.map((cut) => ({ cut, ...withOutcome }));
}

function edges(...methods: string[]) {
  return methods.flatMap((method) => [`before ${method}`, `after ${method}`]);
}

function commits(from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, index) => `commit ${String(index + from)}`);
}

function recover(
  cut: string,
  seconds: readonly string[],
  withOutcome: Omit<RestoreTrial, 'cut'>,
): RestoreTrial[] {
  return seconds.map((second) => ({ cut, second, ...withOutcome }));
}
