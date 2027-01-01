import { expect, test } from 'bun:test';
import { runMoveSweep } from '../../../test-utils/features/run-move-sweep';

test.each(Array.from({ length: 30 }, (_, part) => part))(
  'it ends with one usable imp when the target is killed at any one point, part %d of 30',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'target',
      state: 'stopped',
      part,
      parts: 30,
      endPoint: 90,
    });

    expect(sweep).toStrictEqual({ deaths: [1], wrong: [] });
  },
);

test.each(Array.from({ length: 42 }, (_, part) => part))(
  'it ends with one usable imp when the target is killed at any point and again after it starts, part %d of 42',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'target',
      state: 'sleeping',
      isTwice: true,
      part,
      parts: 42,
      endPoint: 104,
    });

    expect(sweep).toStrictEqual({ deaths: [2], wrong: [] });
  },
);
