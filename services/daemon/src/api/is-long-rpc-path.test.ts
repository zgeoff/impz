import { expect, test } from 'bun:test';
import { callerContract, collectProcedureAccess } from '@impz/api';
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

test.each(['audit/list', 'audit/refused', 'audit/calls'])(
  'it lifts the idle cutoff for an optional imp in %s',
  (path) => {
    expect(isLongRpcPath(`/rpc/${path}`)).toBe(true);
  },
);

test('it lifts the idle cutoff on every installed filtered list path', () => {
  const paths = collectProcedureAccess(callerContract)
    .filter((entry) => entry.access?.on === 'any' && entry.access.filter !== undefined)
    .map((entry) => `/rpc/${entry.path.replaceAll('.', '/')}`);

  expect(paths.filter((path) => !isLongRpcPath(path))).toStrictEqual([]);
});
