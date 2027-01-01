import { expect, test } from 'bun:test';
import { pickUpstream } from './pick-upstream';

test.each([
  [
    'the test upstream of the host',
    'https://api.example.com',
    { origin: 'https://upstream.test:9443', ca: ['TEST CA'] },
  ],
  [
    'the origin of the rule, with no test CA',
    'http://172.17.0.1:18081',
    { origin: 'http://172.17.0.1:18081', ca: null },
  ],
])('it picks %s', (_case, origin, expected) => {
  const upstream = pickUpstream(
    {
      host: 'api.example.com',
      resolveUpstream: () => ({ origin: 'https://upstream.test:9443', ca: ['TEST CA'] }),
    },
    { origin },
  );

  expect(upstream).toStrictEqual(expected);
});
