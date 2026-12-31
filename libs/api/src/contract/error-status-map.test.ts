import { expect, test } from 'bun:test';
import { ERROR_STATUS_MAP } from './error-status-map';

test('it gives the status of a common code, of a code of imp and of a code of a part', () => {
  expect(ERROR_STATUS_MAP).toMatchObject({
    BAD_REQUEST: 400,
    DISK_FULL: 507,
    BUILD_FAILED: 422,
  });
});
