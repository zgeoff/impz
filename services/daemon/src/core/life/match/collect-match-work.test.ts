import { expect, test } from 'bun:test';
import { REMOVE_KIND } from '../../../platform/db/read-open-removals';
import { RESTART_KIND } from '../restart/create-restart-operation';
import { RESTORE_KIND } from '../restore/create-restore-operation';
import { collectMatchWork } from './collect-match-work';

test('it settles every imp of a host with no open work', () => {
  const work = collectMatchWork(
    [
      { id: 'i_oak', state: 'running' },
      { id: 'i_ash', state: 'sleeping' },
    ],
    [],
    new Set(),
  );

  expect(work).toStrictEqual({
    imps: [
      { id: 'i_oak', state: 'running' },
      { id: 'i_ash', state: 'sleeping' },
    ],
    occupied: new Set(),
    removing: new Set(),
    restarting: new Set(),
    restoring: new Set(),
  });
});

test.each([
  {
    name: 'a removal',
    kind: REMOVE_KIND,
    currentStep: 'stop',
    ending: null,
    state: 'running',
    owners: { removing: ['i_oak'], restarting: [], restoring: [] },
  },
  {
    name: 'a restart',
    kind: RESTART_KIND,
    currentStep: 'boot',
    ending: null,
    state: 'running',
    owners: { removing: [], restarting: ['i_oak'], restoring: [] },
  },
  {
    name: 'a swap',
    kind: RESTORE_KIND,
    currentStep: 'swap',
    ending: null,
    state: 'sleeping',
    owners: { removing: [], restarting: [], restoring: ['i_oak'] },
  },
] as const)('it leaves out an imp that is $state while $name is open on it', (row) => {
  const work = collectMatchWork(
    [
      { id: 'i_oak', state: row.state },
      { id: 'i_ash', state: 'running' },
    ],
    [{ kind: row.kind, currentStep: row.currentStep, ending: row.ending, targetId: 'i_oak' }],
    new Set(),
  );

  expect(work).toStrictEqual({
    imps: [{ id: 'i_ash', state: 'running' }],
    occupied: new Set(['i_oak']),
    removing: new Set(row.owners.removing),
    restarting: new Set(row.owners.restarting),
    restoring: new Set(row.owners.restoring),
  });
});

test.each([
  { name: 'a swap of a running imp', currentStep: 'swap', ending: null, state: 'running' },
  { name: 'an undone swap', currentStep: 'swap', ending: 'failed', state: 'sleeping' },
  { name: 'a stage', currentStep: 'stage', ending: null, state: 'sleeping' },
] as const)('it settles the imp of a restore that is open in $name', (row) => {
  const work = collectMatchWork(
    [{ id: 'i_oak', state: row.state }],
    [
      {
        kind: RESTORE_KIND,
        currentStep: row.currentStep,
        ending: row.ending,
        targetId: 'i_oak',
      },
    ],
    new Set(),
  );

  expect(work).toStrictEqual({
    imps: [{ id: 'i_oak', state: row.state }],
    occupied: new Set(['i_oak']),
    removing: new Set(),
    restarting: new Set(),
    restoring: new Set(['i_oak']),
  });
});

test('it leaves out an imp with parked work', () => {
  const work = collectMatchWork([{ id: 'i_oak', state: 'running' }], [], new Set(['i_oak']));

  expect(work).toStrictEqual({
    imps: [],
    occupied: new Set(),
    removing: new Set(),
    restarting: new Set(),
    restoring: new Set(),
  });
});
