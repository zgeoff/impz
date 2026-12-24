import { expect, test } from 'bun:test';
import { runRestoreTrial } from './run-restore-trial';

test.each(['xfs', 'zfs'] as const)(
  'it restores a running imp on %s when nothing comes',
  async (storage) => {
    const trial = await runRestoreTrial({
      storage,
      stateBefore: 'running',
      event: 'die',
      isBootFailing: false,
      stopAt: Number.MAX_SAFE_INTEGER,
    });

    expect(trial).toStrictEqual({
      label: null,
      secondLabel: null,
      end: 'succeeded',
      state: 'running',
      wrong: [],
    });
  },
);
