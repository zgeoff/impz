import { expect, test } from 'bun:test';
import { UnavailableError } from './unavailable-error';

test('it names itself and keeps its message', () => {
  const error = new UnavailableError('no answer from home');

  expect({ name: error.name, message: error.message }).toStrictEqual({
    name: 'UnavailableError',
    message: 'no answer from home',
  });
});
