import { expect, test } from 'bun:test';
import { requireUncutBoot } from './require-uncut-boot';

test.each([
  { name: 'refused', fact: { kind: 'stopped', error: 'impd is stopping' } },
  { name: 'failed', fact: { kind: 'failed', survivor: null, error: 'the guest died' } },
] as const)('it throws for a boot that $name while impd stops', (row) => {
  expect(() => {
    requireUncutBoot(AbortSignal.abort(), row.fact);
  }).toThrow();
});

test.each([
  { name: 'refused', fact: { kind: 'stopped', error: 'the guest never answered' } },
  { name: 'failed', fact: { kind: 'failed', survivor: null, error: 'the guest died' } },
] as const)('it accepts a boot that $name while impd runs', (row) => {
  expect(() => {
    requireUncutBoot(new AbortController().signal, row.fact);
  }).not.toThrow();
});

test('it accepts a boot that was already over when impd stopped', () => {
  expect(() => {
    requireUncutBoot(AbortSignal.abort(), null);
  }).not.toThrow();
});
