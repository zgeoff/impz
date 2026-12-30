import { expect, test } from 'bun:test';
import { createPoolCommitments } from './create-pool-commitments';

// a cap that takes every limit, and a record of the last one each imp got
function setupTest() {
  const caps = new Map<string, number | null>();
  const refused = new Set<number>();

  const commitments = createPoolCommitments({
    setMib: (impId, mib) => {
      if (mib !== null && refused.has(mib)) {
        return false;
      }

      caps.set(impId, mib);

      return true;
    },
    probeCapped: () => Promise.resolve(true),
  });

  return { caps, refused, commitments };
}

test('it holds a granted grow against a settle until its plug is sent', () => {
  const ctx = setupTest();

  ctx.commitments.write('dev', 256);
  ctx.commitments.grow('dev', 512);
  ctx.commitments.raiseGrow('dev');

  ctx.commitments.settle('dev', {
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    heldMib: 0,
  });

  const granted = ctx.commitments.read('dev');

  ctx.commitments.keepGrow('dev');

  ctx.commitments.settle('dev', {
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    heldMib: 0,
  });

  expect({ granted, sent: ctx.commitments.read('dev') }).toStrictEqual({ granted: 512, sent: 256 });
});

test('it gives back a grow whose plug never started, cap and promise alike', () => {
  const ctx = setupTest();

  ctx.commitments.write('dev', 256);
  ctx.commitments.grow('dev', 512);
  ctx.commitments.raiseGrow('dev');
  ctx.commitments.releaseGrow('dev');

  expect(ctx.commitments.read('dev')).toBe(256);
  expect(ctx.caps.get('dev')).toBe(256);
});

test.each(['raise', 'grow'] as const)(
  'it makes no promise with a %s for an imp that counts its whole charge',
  (change) => {
    const ctx = setupTest();
    const isPromised = ctx.commitments[change]('dev', 384);

    expect({ isPromised, promise: ctx.commitments.read('dev') }).toStrictEqual({
      isPromised: false,
      promise: null,
    });
  },
);

test('it refuses a grow whose cap the host does not take', () => {
  const ctx = setupTest();

  ctx.commitments.write('dev', 256);
  ctx.refused.add(512);
  ctx.commitments.grow('dev', 512);

  const isGrown = ctx.commitments.raiseGrow('dev');

  ctx.commitments.releaseGrow('dev');

  expect(isGrown).toBeFalse();
  expect(ctx.commitments.read('dev')).toBe(256);
});

test('it ignores a reading begun before a new grow was granted and sent', () => {
  const ctx = setupTest();

  ctx.commitments.write('old', 256);

  const finish = ctx.commitments.beginReading('old');

  ctx.commitments.grow('old', 512);
  ctx.commitments.raiseGrow('old');
  ctx.commitments.keepGrow('old');

  finish({ baseMib: 256, pluggedMib: 0, requestedMib: 0, heldMib: 0 });

  expect(ctx.caps.get('old')).toBe(512);
});

test('it keeps the promise when the host refuses the lower cap', () => {
  const ctx = setupTest();

  ctx.commitments.write('dev', 512);
  ctx.refused.add(256);

  ctx.commitments.settle('dev', {
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    heldMib: 0,
  });

  expect(ctx.commitments.read('dev')).toBe(512);
});

test('it promises nothing on a host with no cap', () => {
  const commitments = createPoolCommitments(null);

  commitments.write('dev', 256);

  expect(commitments.read('dev')).toBeNull();
  expect(commitments.isEnforced).toBeFalse();
});

test('it retains the prior installed pool charge when restoring its cap throws', () => {
  const writes: (number | null)[] = [];

  const commitments = createPoolCommitments({
    setMib: (_impID, mib) => {
      writes.push(mib);

      if (writes.length === 3) {
        throw new Error('cap restore failed');
      }

      return true;
    },
    probeCapped: () => Promise.resolve(true),
  });

  commitments.write('dev', 256);
  commitments.grow('dev', 512);
  commitments.raiseGrow('dev');
  commitments.releaseGrow('dev');

  expect({
    writes,
    bookedMib: commitments.read('dev'),
    isGrowing: commitments.isGrowing('dev'),
  }).toStrictEqual({
    writes: [256, 512, 256],
    bookedMib: 512,
    isGrowing: false,
  });
});

test('it preserves a snapshot cap when an overlapping grow is released', () => {
  const ctx = setupTest();

  ctx.commitments.write('dev', 512);
  ctx.commitments.grow('dev', 640);
  ctx.commitments.raise('dev', 768);

  const growing = ctx.commitments.isGrowing('dev');

  ctx.commitments.releaseGrow('dev');

  expect({
    growing,
    cap: ctx.caps.get('dev'),
    committed: ctx.commitments.read('dev'),
  }).toStrictEqual({
    growing: true,
    cap: 768,
    committed: 768,
  });
});
