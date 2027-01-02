import { expect, test } from 'bun:test';
import { buildRefused } from '../../core/tables/refused';
import { requireAnswer } from './require-answer';

test('it throws a refusal as the error that carries its code, message and data', () => {
  const data = { kind: 'network', name: 'lab' };
  const refused = buildRefused('NOT_FOUND', 'network lab not found', data);

  expect(() => {
    requireAnswer(refused);
  }).toThrow(
    expect.objectContaining({ code: 'NOT_FOUND', message: 'network lab not found', data }),
  );
});

test.each([[null], ['lab'], [{ name: 'lab' }]])('it returns %j, which is no refusal', (answer) => {
  expect(requireAnswer(answer)).toBe(answer);
});
