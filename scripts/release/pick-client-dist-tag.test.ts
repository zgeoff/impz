import { expect, test } from 'bun:test';
import { pickClientDistTag } from './pick-client-dist-tag.ts';

test('#pickClientDistTag takes latest when npm has no latest yet', () => {
  expect(pickClientDistTag('1.0.0', '')).toBe('latest');
});

test('#pickClientDistTag takes latest for a version newer than latest', () => {
  expect(pickClientDistTag('8.20.0', '8.19.0')).toBe('latest');
});

test('#pickClientDistTag takes latest for the version that latest names', () => {
  expect(pickClientDistTag('8.19.0', '8.19.0')).toBe('latest');
});

test('#pickClientDistTag takes previous for a version older than latest', () => {
  expect(pickClientDistTag('8.18.2', '8.19.0')).toBe('previous');
});

test('#pickClientDistTag compares numbers, not text', () => {
  expect(pickClientDistTag('8.9.0', '8.10.0')).toBe('previous');
});
