import { expect, test } from 'bun:test';
import { isLongRpcPath } from './is-long-rpc-path';

test.each([
  { pathname: '/rpc/moves/send', isLong: true },
  { pathname: '/rpc/moves/status', isLong: true },
  { pathname: '/rpc/imps/create', isLong: true },
  { pathname: '/rpc/imps/list', isLong: false },
  { pathname: '/rpc/operations/wait', isLong: true },
  { pathname: '/rpc/moves/send/extra', isLong: false },
])('it answers $isLong for $pathname', (row) => {
  expect(isLongRpcPath(row.pathname)).toBe(row.isLong);
});

test.each(['leases/list', 'audit/list', 'audit/refused', 'audit/calls'])(
  'it lifts the idle cutoff for an optional imp in %s',
  (path) => {
    expect(isLongRpcPath(`/rpc/${path}`)).toBe(true);
  },
);
