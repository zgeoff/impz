import { expect, test } from 'bun:test';
import { runMoveSweep } from '../../../test-utils/features/run-move-sweep';

test.each(Array.from({ length: 36 }, (_, part) => part))(
  'it ends with one usable imp when the source gives up and is killed twice, part %d of 36',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'source',
      state: 'sleeping',
      givenUpAt: 'source',
      isTwice: true,
      part,
      parts: 36,
      endPoint: 86,
    });

    expect(sweep).toStrictEqual({ deaths: [2], wrong: [] });
  },
);

test.each(Array.from({ length: 38 }, (_, part) => part))(
  'it ends with one usable imp when the target gives up and the source is killed twice, part %d of 38',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'source',
      state: 'sleeping',
      givenUpAt: 'target',
      isTwice: true,
      part,
      parts: 38,
      endPoint: 92,
    });

    expect(sweep).toStrictEqual({ deaths: [2], wrong: [] });
  },
);

test.each(Array.from({ length: 18 }, (_, part) => part))(
  'it ends with one usable imp when the source gives up and the target is killed twice, part %d of 18',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'target',
      state: 'sleeping',
      givenUpAt: 'source',
      isTwice: true,
      part,
      parts: 18,
      endPoint: 50,
    });

    expect(sweep).toStrictEqual({ deaths: [2], wrong: [] });
  },
);

test.each(Array.from({ length: 18 }, (_, part) => part))(
  'it ends with one usable imp when the target gives up and is killed twice, part %d of 18',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'target',
      state: 'sleeping',
      givenUpAt: 'target',
      isTwice: true,
      part,
      parts: 18,
      endPoint: 50,
    });

    expect(sweep).toStrictEqual({ deaths: [2], wrong: [] });
  },
);
