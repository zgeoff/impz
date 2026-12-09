import { expect, test } from 'bun:test';
import { isLongRpcPath } from './is-long-rpc-path';

test.each([
  { pathname: '/rpc/moves/send', isLong: true },
  { pathname: '/rpc/moves/status', isLong: false },
  { pathname: '/rpc/imps/create', isLong: false },
  { pathname: '/rpc/moves/send/extra', isLong: false },
])('it answers $isLong for $pathname', (row) => {
  expect(isLongRpcPath(row.pathname)).toBe(row.isLong);
});
