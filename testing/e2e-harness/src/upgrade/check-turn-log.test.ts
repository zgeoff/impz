import { expect, test } from 'bun:test';
import { checkTurnLog } from './check-turn-log';

test('it accepts a complete log with no nested wait', () => {
  expect(() => {
    checkTurnLog('INFO impd.api api on :9090\nINFO impd.stop every imp asleep in 83ms');
  }).not.toThrow();
});

test('it refuses missing startup evidence', () => {
  expect(() => {
    checkTurnLog('INFO impd.stop every imp asleep in 83ms');
  }).toThrow(/startup/u);
});

test('it catches a nested wait even during shutdown', () => {
  const warning = 'WARNING impd.imps imp=oak nested wait for imp pine while holding ash';

  expect(() => {
    checkTurnLog(
      ['INFO impd.api api on :9090', 'INFO impd.stop every imp asleep in 83ms', warning].join('\n'),
    );
  }).toThrow(warning);
});

test('it refuses an incomplete log after startup', () => {
  expect(() => {
    checkTurnLog('INFO impd.api api on :9090');
  }).toThrow(/shutdown/u);
});
