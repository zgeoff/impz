import { expect, test } from 'bun:test';
import { formatPrincipal } from './format-principal';

test('#formatPrincipal names a principal by its kind and display', () => {
  expect(formatPrincipal({ kind: 'tailnet', display: 'alice@example.com' })).toBe(
    'tailnet alice@example.com',
  );
});
