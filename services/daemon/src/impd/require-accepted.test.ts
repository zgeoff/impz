import { expect, test } from 'bun:test';
import { buildRefused } from '../core/tables/refused';
import { requireAccepted } from './require-accepted';

test('it throws a refusal as the error that carries its code, message and data', () => {
  const data = { kind: 'network', name: 'lab' };
  const refused = buildRefused('NOT_FOUND', 'network lab not found', data);

  expect(() => {
    requireAccepted(refused);
  }).toThrow(
    expect.objectContaining({ code: 'NOT_FOUND', message: 'network lab not found', data }),
  );
});

test('it returns when nothing was refused', () => {
  expect(() => {
    requireAccepted(null);
  }).not.toThrow();
});
