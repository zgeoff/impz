import { expect, test } from 'bun:test';
import { collectMints } from './collect-mints';

test('it keeps the requests for an installation token, and drops every other request', () => {
  const lookup = { method: 'GET', path: '/users/octo-org/installation', headers: {}, body: '' };

  const first = {
    method: 'POST',
    path: '/app/installations/1/access_tokens',
    headers: {},
    body: '',
  };

  const second = {
    method: 'POST',
    path: '/app/installations/2/access_tokens?per_page=1',
    headers: {},
    body: '',
  };

  expect(collectMints([lookup, first, second])).toStrictEqual([first, second]);
});
