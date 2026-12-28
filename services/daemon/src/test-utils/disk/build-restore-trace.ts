import type { RestoreTrial } from './types';

export function buildRestoreTrace(trial: RestoreTrial, recovery: boolean, xfs: boolean) {
  const events = recovery ? buildRecovery(trial, xfs) : buildInitial(trial);
  const point = recovery ? trial.second : trial.cut;

  if (point === 'memory removed before dropStage') {
    events.splice(events.indexOf('after dropStage'), 0, point);
  }

  let commits = 0;

  return events.flatMap((event) =>
    typeof event === 'string'
      ? [event]
      : Array.from({ length: event }, () => `commit ${String(++commits)}`),
  );
}

const drop = ['before dropStage', 'after dropStage'];
const stage = ['before stageDisk', 'after stageDisk'];
const stop = ['before stopVm', 'before stopGroup', 'stop', 'after stopGroup', 'after stopVm'];

const memory = [
  'before isMemoryUsed',
  'after isMemoryUsed',
  1,
  'before markMemoryUsed',
  'after markMemoryUsed',
];

function buildRecovery(trial: RestoreTrial, xfs: boolean) {
  if (trial.cut === 'after stageDisk') {
    if (trial.variant === 'sleep') {
      return ['before queue', 3, ...stage, 4, ...memory];
    }

    return [
      'before queue',
      1,
      'vmState',
      'agentReady',
      3,
      ...stage,
      3,
      ...stop,
      2,
      'before swapDisk',
    ];
  }

  if (trial.cut === 'after launch') {
    // Undo records when the launched VM could last have written to disk.
    return ['before queue', 8, ...drop, 2];
  }

  if (trial.variant === 'cancel') {
    return ['before queue', 4, ...boot(trial), 1, ...drop, 2];
  }

  const savedAgain = xfs && trial.cut === 'retired' ? ['retired'] : [];

  return ['before queue', 2, 'before swapDisk', ...savedAgain, 'after swapDisk', ...finish(trial)];
}

const launch = ['before bootVm', 3, 'before launch', 'boot', 'after launch'];

const configure = [
  1,
  'before configureBoot',
  'after configureBoot',
  1,
  'before resume',
  'guestResume',
  'after resume',
  1,
  'before waitForGuest',
  'after waitForGuest',
  2,
];

function boot(trial: RestoreTrial) {
  const actions = trial.failBoot === true ? [3] : configure;

  return [...launch, ...actions, 'after bootVm'];
}

const clear = ['before clearMemory', ...drop, 'after clearMemory'];
const probe = ['before probeVm', 'after probeVm'];

function finish(trial: RestoreTrial) {
  return [3, ...boot(trial), 2, ...clear, 1, ...(trial.failBoot === true ? [] : probe), 1];
}

function buildInitial(trial: RestoreTrial) {
  const asleep = trial.variant === 'sleep' || trial.variant === 'lost';
  const admission = asleep ? [] : ['before preflight', 'after preflight'];
  const start = [...admission, 'before queue', 3, ...stage];

  if (trial.variant === 'stage-failure') {
    return [...start, 1, ...drop];
  }

  const halt = asleep ? [4, ...memory] : [3, ...stop, 2];
  const replace = [...start, ...halt, 'before swapDisk'];

  if (trial.variant === 'lost') {
    return [
      ...replace,
      'after swapDisk',
      'before clearMemoryMark',
      'after clearMemoryMark',
      2,
      ...drop,
      2,
    ];
  }

  if (trial.variant === 'running-loss') {
    return [...replace, 'after swapDisk'];
  }

  return [...replace, 'retired', 'after swapDisk', ...finish(trial)];
}
