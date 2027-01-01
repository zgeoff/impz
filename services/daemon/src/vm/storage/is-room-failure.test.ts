import { expect, test } from 'bun:test';
import { buildExitError } from '../../platform/process/build-exit-error';
import { isRoomFailure } from './is-room-failure';

test.each([
  { stderr: 'cannot create snapshot: out of space', isRoom: true },
  { stderr: 'cp: error writing disk: No space left on device', isRoom: true },
  { stderr: 'cp: error writing disk: Disk quota exceeded', isRoom: true },
  { stderr: 'cannot create snapshot: dataset already exists', isRoom: false },
])('it answers $isRoom for a command that printed "$stderr"', (row) => {
  const error = buildExitError(['zfs', 'snapshot'], { exitCode: 1, stderr: row.stderr });

  expect(isRoomFailure(error)).toBe(row.isRoom);
});

test('it finds a full disk in the cause of an error', () => {
  const full = Object.assign(new Error('write failed'), { code: 'ENOSPC' });

  expect(isRoomFailure(new Error('the capture failed', { cause: full }))).toBeTrue();
});
