import { expect, test } from 'bun:test';
import { requireRegisteredParts } from './require-registered-parts';

test('it keeps the registration order independently of the discovery order', () => {
  const folders = { colors: 'features', lights: 'services' };
  const parts = [{ name: 'lights' }, { name: 'colors' }];

  expect([...requireRegisteredParts(folders, parts)]).toStrictEqual(['lights', 'colors']);
});

test('it counts a tableless registration just once', () => {
  const parts = [{ name: 'hints' }, { name: 'hints' }];

  expect(() => requireRegisteredParts({ hints: 'services' }, parts)).toThrow(
    'Duplicate registration: hints',
  );
});

test('it refuses an omitted part even when it has no tables or procedures', () => {
  expect(() => requireRegisteredParts({ colors: 'features' }, [])).toThrow(
    'Missing registration: colors',
  );
});

test('it refuses a registration that has no source folder', () => {
  expect(() => requireRegisteredParts({}, [{ name: 'lights' }])).toThrow(
    'No folder for part: lights',
  );
});
