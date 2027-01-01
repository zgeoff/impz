import { expect, mock, test } from 'bun:test';
import { network } from '@impz/shared/test-utils/network';
import { createFakeClock } from '@zgeoff/testing/clock';
import { HttpResponse, http } from 'msw';
import { buildHttpsTools } from '../../../impd/build-https-tools';
import { createStubCloudflareApi } from '../../../test-utils/features/create-stub-cloudflare-api';
import { buildStubFetch } from '../../../test-utils/platform/build-stub-fetch';
import { createDnsProvider } from './create-dns-provider';

test('it sends a challtestsrv provider’s records to its API', async () => {
  const received = mock<(path: string) => void>();

  network.use(
    http.post('http://challtestsrv.test:8055/:command', (info) => {
      received(new URL(info.request.url).pathname);

      return new HttpResponse(null, { status: 200 });
    }),
  );

  const provider = createDnsProvider(
    { provider: 'challtestsrv', token: null, apiUrl: 'http://challtestsrv.test:8055' },
    null,
    { ...buildHttpsTools(), clock: createFakeClock(), fetch },
  );

  await provider.addTxt('_acme-challenge.imp.test', 'v');

  expect(received).toHaveBeenCalledExactlyOnceWith('/set-txt');
});

test('it sends a Cloudflare provider’s calls to Cloudflare with the token', async () => {
  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const provider = createDnsProvider(
    { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
    { read: () => Promise.resolve('cf-token'), check: null },
    { ...buildHttpsTools(), clock: createFakeClock(), fetch },
  );

  await provider.addTxt('_acme-challenge.imp.test', 'v');

  expect(api.readRecords().map((record) => record.content)).toStrictEqual(['v']);
});

test('it sends a Cloudflare provider’s calls to the API the config names', async () => {
  const received = mock<(url: string) => void>();

  network.use(
    http.get('https://cloudflare.proxy.test/client/v4/zones', (info) => {
      received(info.request.url);

      return HttpResponse.json({ success: true, errors: [], messages: [], result: [] });
    }),
  );

  const provider = createDnsProvider(
    {
      provider: 'cloudflare',
      token: { kind: 'value', value: 'cf-token' },
      apiUrl: 'https://cloudflare.proxy.test/client/v4',
    },
    { read: () => Promise.resolve('cf-token'), check: null },
    { ...buildHttpsTools(), clock: createFakeClock(), fetch },
  );

  await expect(provider.setA('imp.test', '100.64.0.7')).toReject();

  expect(received).toHaveBeenCalledWith(
    'https://cloudflare.proxy.test/client/v4/zones?name=imp.test',
  );
});

test('it rejects a Cloudflare provider with no token', () => {
  expect(() =>
    createDnsProvider({ provider: 'cloudflare', token: null, apiUrl: null }, null, {
      ...buildHttpsTools(),
      clock: createFakeClock(),
      fetch,
    }),
  ).toThrowWithMessage(Error, 'IMP_DNS_PROVIDER=cloudflare needs a token');
});

test('it hands the fetch it is given to the provider it builds', async () => {
  const send = buildStubFetch(() => new Response(null, { status: 200 }));

  const provider = createDnsProvider(
    { provider: 'challtestsrv', token: null, apiUrl: 'http://challtestsrv.test:8055' },
    null,
    { ...buildHttpsTools(), clock: createFakeClock(), fetch: send },
  );

  await provider.addTxt('_acme-challenge.imp.test', 'v');

  expect(send).toHaveBeenCalledTimes(1);
});
