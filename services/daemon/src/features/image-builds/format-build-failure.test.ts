import { expect, test } from 'bun:test';
import { formatBuildFailure } from './format-build-failure';

test('it names the step and its exit code before the last lines', () => {
  const text = formatBuildFailure({
    step: '[2/2] RUN make all',
    exitCode: 2,
    lines: ['#5 [2/2] RUN make all', '#5 ERROR: exit code: 2'],
  });

  expect(text).toBe(
    'docker build failed at [2/2] RUN make all, with exit code 2:\n#5 [2/2] RUN make all\n#5 ERROR: exit code: 2',
  );
});

test('it gives the lines alone for a build that failed outside a step', () => {
  const text = formatBuildFailure({ step: null, exitCode: null, lines: ['no such file'] });

  expect(text).toBe('docker build failed:\nno such file');
});
