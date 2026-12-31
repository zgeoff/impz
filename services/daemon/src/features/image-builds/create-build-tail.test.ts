import { expect, test } from 'bun:test';
import { createBuildTail } from './create-build-tail';

test('it names the step that failed and its exit code, with the lines that led to it', () => {
  const tail = createBuildTail();

  tail.readLine('#5 [2/3] RUN make all');
  tail.readLine('#6 [other 1/1] RUN sleep 9');
  tail.readLine('#5 0.215 cc: no such file: main.c');

  tail.readLine(
    '#5 ERROR: process "/bin/sh -c make all" did not complete successfully: exit code: 2',
  );

  tail.readLine('#6 CANCELED');
  tail.readLine('ERROR: failed to solve: process "/bin/sh -c make all": exit code: 2');

  expect(tail.readFailure()).toStrictEqual({
    step: '[2/3] RUN make all',
    exitCode: 2,
    lines: [
      '#5 [2/3] RUN make all',
      '#6 [other 1/1] RUN sleep 9',
      '#5 0.215 cc: no such file: main.c',
      '#5 ERROR: process "/bin/sh -c make all" did not complete successfully: exit code: 2',
      '#6 CANCELED',
      'ERROR: failed to solve: process "/bin/sh -c make all": exit code: 2',
    ],
  });
});

test('it keeps the last 20 lines, and the name of a step that started before them', () => {
  const tail = createBuildTail();

  tail.readLine('#4 [1/2] RUN ./long.sh');

  for (const index of Array.from({ length: 30 }).keys()) {
    tail.readLine(`#4 ${String(index)}.0 line ${String(index)}`);
  }

  tail.readLine('#4 ERROR: process "/bin/sh -c ./long.sh": exit code: 137');

  const failure = tail.readFailure();

  expect({ ...failure, lines: [failure.lines.length, failure.lines.at(0)] }).toStrictEqual({
    step: '[1/2] RUN ./long.sh',
    exitCode: 137,
    lines: [20, '#4 11.0 line 11'],
  });
});

test('it names the step that wrote last for a build that was cut', () => {
  const tail = createBuildTail();

  tail.readLine('#5 [2/3] RUN make all');
  tail.readLine('#6 [other 1/1] RUN sleep 9');
  tail.readLine('#5 0.215 cc main.c');

  expect(tail.readCut()).toStrictEqual({
    step: '[2/3] RUN make all',
    exitCode: null,
    lines: ['#5 [2/3] RUN make all', '#6 [other 1/1] RUN sleep 9', '#5 0.215 cc main.c'],
  });
});

test('it reads no step and no exit code from a build that failed outside a step', () => {
  const tail = createBuildTail();

  tail.readLine('ERROR: Cannot connect to the Docker daemon');

  expect(tail.readFailure()).toStrictEqual({
    step: null,
    exitCode: null,
    lines: ['ERROR: Cannot connect to the Docker daemon'],
  });
});
