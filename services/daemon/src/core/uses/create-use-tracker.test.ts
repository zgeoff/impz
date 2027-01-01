import { expect, test } from 'bun:test';
import { createUseTracker } from './create-use-tracker';

test('it counts no uses for an imp that was never opened', () => {
  const tracker = createUseTracker();

  expect(tracker.count('a')).toBe(0);
});

test.each(['exec', 'proxy', 'ssh', 'tunnel'])(
  'it counts a %s use under its word and in the imp total',
  (countAs) => {
    const tracker = createUseTracker();

    tracker.open('a', countAs);

    expect({ counted: tracker.count('a', countAs), total: tracker.count('a') }).toStrictEqual({
      counted: 1,
      total: 1,
    });
  },
);

test('it adds the uses of every word into the imp total', () => {
  const tracker = createUseTracker();

  tracker.open('a', 'exec');
  tracker.open('a', 'proxy');
  tracker.open('a', 'ssh');
  tracker.open('a', 'tunnel');

  expect(tracker.count('a')).toBe(4);
});

test('it counts only the uses of the word asked for', () => {
  const tracker = createUseTracker();

  tracker.open('a', 'exec');
  tracker.open('a', 'proxy');
  tracker.open('a', 'proxy');

  expect(tracker.count('a', 'proxy')).toBe(2);
});

test('it keeps the uses of one imp out of another imp total', () => {
  const tracker = createUseTracker();

  tracker.open('a', 'exec');
  tracker.open('b', 'proxy');

  expect(tracker.count('b')).toBe(1);
});

test('it stops counting a use once it ends', () => {
  const tracker = createUseTracker();
  const endExec = tracker.open('a', 'exec');

  tracker.open('a', 'proxy');

  endExec();

  expect(tracker.count('a')).toBe(1);
});

test('it counts no uses once every use ends', () => {
  const tracker = createUseTracker();
  const endExec = tracker.open('a', 'exec');
  const endProxy = tracker.open('a', 'proxy');

  endExec();
  endProxy();

  expect(tracker.count('a')).toBe(0);
});

test('it ignores a second end of the same use', () => {
  const tracker = createUseTracker();
  const endExec = tracker.open('a', 'exec');

  tracker.open('a', 'exec');

  endExec();
  endExec();

  expect(tracker.count('a', 'exec')).toBe(1);
});
