import { expect, test } from 'bun:test';
import { buildLinkTarget } from './build-link-target';

test.each<[string, { origin: string; url: `/${string}` }]>([
  ['http://impd.test', { origin: 'http://impd.test', url: '/rpc' }],
  ['http://impd.test/', { origin: 'http://impd.test', url: '/rpc' }],
  ['https://host.test:8443/imp/', { origin: 'https://host.test:8443', url: '/imp/rpc' }],
  [
    'http://impd.test/prefix?route=blue',
    { origin: 'http://impd.test', url: '/prefix/rpc?route=blue' },
  ],
])(
  'it splits %s into the origin and the path of its RPC route, with its query string',
  (base, target) => {
    expect(buildLinkTarget(base)).toStrictEqual(target);
  },
);
