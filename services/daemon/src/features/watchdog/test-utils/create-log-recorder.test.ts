import { expect, test } from 'bun:test';
import { createLogRecorder } from './create-log-recorder';

test('it keeps each line with its level, the imp and the fields filled in', () => {
  const recorder = createLogRecorder();
  const log = recorder.log('cedar');

  log.info('the agent answers again');
  log.warn('silent for {silentS}s', { silentS: '60' });

  expect(recorder.lines).toStrictEqual([
    'INFO cedar: the agent answers again',
    'WARNING cedar: silent for 60s',
  ]);
});
