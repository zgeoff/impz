import { expect, test } from 'bun:test';
import { checkFreeName } from './check-free-name';

test('it refuses an imp named like the label of the API host', () => {
  const https = { domain: 'imp.example.com', apiHost: 'dash.imp.example.com' };

  expect(checkFreeName(https, 'dash')).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message:
      "imp name dash is taken: dash.imp.example.com serves impd's API and dashboard (IMP_API_HOST), so an imp served at dash would share its host; choose another name",
  });
});

test('it refuses a service whose address is the label of the API host', () => {
  const https = { domain: 'imp.example.com', apiHost: 'web--shop.imp.example.com' };

  expect(checkFreeName(https, 'shop', null, { web: 3000 })).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message:
      "service web of imp shop cannot have an address: web--shop.imp.example.com serves impd's API and dashboard (IMP_API_HOST); choose another service or imp name",
  });
});

test('it allows any other name', () => {
  const https = { domain: 'imp.example.com', apiHost: 'dash.imp.example.com' };

  expect(checkFreeName(https, 'dev')).toBeNull();
});

test('it allows every name when the API is on the bare domain', () => {
  const https = { domain: 'imp.example.com', apiHost: 'imp.example.com' };

  expect(checkFreeName(https, 'dash')).toBeNull();
});

test('it allows every name when HTTPS is off', () => {
  expect(checkFreeName(null, 'dash')).toBeNull();
});

test('it refuses an imp in a project whose host label is the label of the API host', () => {
  const https = { domain: 'imp.example.com', apiHost: 'dash--shop.imp.example.com' };

  expect(checkFreeName(https, 'dash', 'shop')).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message:
      "imp name dash is taken: dash--shop.imp.example.com serves impd's API and dashboard (IMP_API_HOST), so an imp served at dash--shop would share its host; choose another name",
  });
});

test('it allows an imp in a project whose name alone is the label of the API host', () => {
  const https = { domain: 'imp.example.com', apiHost: 'dash.imp.example.com' };

  expect(checkFreeName(https, 'dash', 'shop')).toBeNull();
});
