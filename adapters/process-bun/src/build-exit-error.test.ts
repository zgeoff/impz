import { expect, test } from 'bun:test';
import { buildExitError } from './build-exit-error';

test('it names the command, its exit code and its trimmed stderr', () => {
  expect(
    buildExitError(['zfs', 'destroy', 'pool/a'], { exitCode: 1, stderr: ' busy \n' }),
  ).toStrictEqual(new Error('zfs destroy pool/a exited 1: busy'));
});
