import { expect, test } from 'bun:test';
import { buildExitError } from './build-exit-error';

test('#buildExitError names the command, its exit code and its stderr', () => {
  expect(
    buildExitError(['zfs', 'destroy', 'pool/a'], { exitCode: 1, stderr: ' busy \n', stdout: 'x' }),
  ).toStrictEqual(new Error('zfs destroy pool/a exited 1: busy'));
});

test('#buildExitError falls back to stdout when stderr is empty', () => {
  expect(buildExitError(['tar'], { exitCode: 2, stderr: '', stdout: 'why\n' })).toStrictEqual(
    new Error('tar exited 2: why'),
  );
});

test('#buildExitError takes a result with no stdout', () => {
  expect(buildExitError(['tar'], { exitCode: 2, stderr: '' })).toStrictEqual(
    new Error('tar exited 2: '),
  );
});
