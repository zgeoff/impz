import { expect, test } from 'bun:test';
import { toMadeImp } from './to-made-imp';

test('it names the imp that a fork made from the answer of the fork', () => {
  const made = toMadeImp(
    'imps.fork',
    { id: null, project: 'shop', name: 'dev' },
    { id: 'imp-made', project: 'blog', name: 'dev' },
  );

  expect(made).toStrictEqual({ id: 'imp-made', project: 'blog', name: 'dev' });
});

test('it keeps the imp that any other call named', () => {
  const named = { id: 'imp-old', project: null, name: 'dev' };

  expect(toMadeImp('imps.sleep', named, { id: 'imp-made', name: 'other' })).toStrictEqual(named);
});
