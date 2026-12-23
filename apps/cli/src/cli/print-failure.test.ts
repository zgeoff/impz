import { expect, test } from 'bun:test';
import { systemClock } from '@zgeoff/std';
import { readProcessIO } from './command-io';
import { printFailure } from './print-failure';
import { RefusedError } from './refused-error';
import { UnavailableError } from './unavailable-error';
import { UsageError } from './usage-error';

test.each([
  [
    new RefusedError('NOT_FOUND', 'no imp dev'),
    '{"error":{"kind":"refused","code":"NOT_FOUND","message":"no imp dev"}}',
    1,
  ],
  [new UsageError('no name'), '{"error":{"kind":"usage","message":"no name"}}', 2],
  [new UnavailableError('no answer'), '{"error":{"kind":"unavailable","message":"no answer"}}', 3],
  [new Error('boom'), '{"error":{"kind":"bug","message":"boom"}}', 4],
])('it prints %p as one JSON line and returns its exit code', (thrown, line, code) => {
  const printed: string[] = [];

  const io = {
    ...readProcessIO(systemClock),
    printError: (text: string) => {
      printed.push(text);
    },
  };

  const exitCode = printFailure(thrown, io, false);

  expect({ printed, exitCode }).toStrictEqual({ printed: [line], exitCode: code });
});

test('it prints one sentence with --human and returns the same exit code', () => {
  const printed: string[] = [];

  const io = {
    ...readProcessIO(systemClock),
    printError: (text: string) => {
      printed.push(text);
    },
  };

  const exitCode = printFailure(new RefusedError('NOT_FOUND', 'no imp dev'), io, true);

  expect({ printed, exitCode }).toStrictEqual({ printed: ['impz: no imp dev'], exitCode: 1 });
});
