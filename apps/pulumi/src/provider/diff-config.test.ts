import { expect, test } from 'bun:test';
import { UNKNOWN, buildSecretValue } from '../values';
import { diffConfig } from './diff-config';

test('it replaces the resources when the url changes', () => {
  expect(
    diffConfig({ url: 'https://one.example.com' }, { url: 'https://two.example.com' }),
  ).toStrictEqual({ changes: true, replaces: ['url'] });
});

test('it replaces the resources when the url is not known yet', () => {
  expect(diffConfig({ url: 'https://one.example.com' }, { url: UNKNOWN })).toStrictEqual({
    changes: true,
    replaces: ['url'],
  });
});

test('it changes the provider without a replacement when only the token changes', () => {
  expect(
    diffConfig(
      { url: 'https://one.example.com', token: buildSecretValue('dummy-one') },
      { url: 'https://one.example.com', token: buildSecretValue('dummy-two') },
    ),
  ).toStrictEqual({ changes: true, replaces: [] });
});

test('it reports no change for the same config', () => {
  expect(
    diffConfig(
      { url: 'https://one.example.com', token: buildSecretValue('dummy-one') },
      { url: 'https://one.example.com', token: buildSecretValue('dummy-one') },
    ),
  ).toStrictEqual({ changes: false, replaces: [] });
});
