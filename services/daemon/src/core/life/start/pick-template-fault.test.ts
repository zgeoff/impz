import { expect, test } from 'bun:test';
import { pickTemplateFault } from './pick-template-fault';

test.each([
  { step: 'launch', expected: 'load' },
  { step: 'loadMemory', expected: 'load' },
  { step: 'resume', expected: 'load' },
  { step: 'waitForGuest', expected: 'agent' },
  { step: 'claimGuest', expected: null },
  { step: null, expected: null },
])('#pickTemplateFault answers $expected for the step $step', (row) => {
  expect(pickTemplateFault(row.step)).toBe(row.expected);
});
