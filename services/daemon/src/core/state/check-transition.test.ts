import { expect, test } from 'bun:test';
import { buildRefused } from '../tables/refused';
import { checkTransition } from './check-transition';

test('it allows a change that the lifecycle table lists', () => {
  expect(checkTransition('running', 'sleeping', 'sleep')).toBeNull();
});

test('it refuses a change that the table does not list, and names the states that allow it', () => {
  expect(checkTransition('stopped', 'sleeping', 'sleep')).toStrictEqual(
    buildRefused('INVALID_STATE', 'cannot sleep an imp that is stopped (allowed: running)', {
      state: 'stopped',
      allowed: ['running'],
    }),
  );
});
