import { expect, test } from 'bun:test';
import { loadConfig } from '../../config';

test('it reads the HTTPS settings when IMP_DOMAIN is set', () => {
  const config = loadConfig({
    IMP_DOMAIN: 'Imp.Example.com.',
    IMP_DNS_PROVIDER: 'cloudflare',
    IMP_DNS_API_TOKEN: 'cf-token',
    IMP_ACME_EMAIL: 'ops@example.com',
  });

  expect(config.https).toStrictEqual({
    domain: 'imp.example.com',
    apiHost: 'imp.example.com',
    httpsPort: 443,
    httpPort: 80,
    dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
    acmeDirectory: 'https://acme-v02.api.letsencrypt.org/directory',
    acmeEmail: 'ops@example.com',
    acmeCaFile: null,
    public: null,
  });
});

test('it turns on the public listeners on ports of their own when IMP_PUBLIC_IP is set', () => {
  const config = loadConfig({
    IMP_DOMAIN: 'imp.example.com',
    IMP_DNS_PROVIDER: 'cloudflare',
    IMP_DNS_API_TOKEN: 'cf-token',
    IMP_PUBLIC_IP: '203.0.113.7',
  });

  expect(config.https?.public).toStrictEqual({
    ip: '203.0.113.7',
    httpsPort: 7443,
    httpPort: 7480,
  });
});

test('it refuses IMP_PUBLIC_IP without IMP_DOMAIN', () => {
  expect(() => loadConfig({ IMP_PUBLIC_IP: '203.0.113.7' })).toThrow(
    'IMP_PUBLIC_IP needs IMP_DOMAIN',
  );
});

test('it refuses an IMP_PUBLIC_IP that is a name', () => {
  expect(() =>
    loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'cf-token',
      IMP_PUBLIC_IP: 'example.com',
    }),
  ).toThrow(/"path": \[\s*"IMP_PUBLIC_IP"/u);
});

test('it leaves HTTPS off without IMP_DOMAIN, whatever else is set', () => {
  expect(loadConfig({ IMP_DNS_PROVIDER: 'cloudflare' }).https).toBeNull();
});

test('it serves the API on its own host when IMP_API_HOST is one label below the domain', () => {
  const https = loadConfig({
    IMP_DOMAIN: 'imp.example.com',
    IMP_API_HOST: 'Dash.imp.example.com.',
    IMP_DNS_PROVIDER: 'cloudflare',
    IMP_DNS_API_TOKEN: 'cf-token',
  }).https;

  expect(https).toMatchObject({ domain: 'imp.example.com', apiHost: 'dash.imp.example.com' });
});

test.each([
  ['imp.example.com', 'the domain itself'],
  ['a.dash.imp.example.com', 'two labels below the domain'],
  ['dash.other.example.com', 'a host under another domain'],
  ['dashimp.example.com', 'a host that only ends with the domain'],
])('it refuses IMP_API_HOST %s, %s', (apiHost) => {
  expect(() =>
    loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_API_HOST: apiHost,
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'cf-token',
    }),
  ).toThrow('IMP_API_HOST');
});

test('it refuses IMP_API_HOST without IMP_DOMAIN', () => {
  expect(() => loadConfig({ IMP_API_HOST: 'dash.imp.example.com' })).toThrow(
    'IMP_API_HOST needs IMP_DOMAIN',
  );
});

test('it refuses an IMP_API_HOST that is no domain name', () => {
  expect(() =>
    loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_API_HOST: 'dash_.imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'cf-token',
    }),
  ).toThrow('IMP_API_HOST must be a domain name');
});

test('it refuses a domain without a DNS provider', () => {
  expect(() => loadConfig({ IMP_DOMAIN: 'imp.example.com' })).toThrow('IMP_DNS_PROVIDER');
});

test('it refuses the cloudflare provider without an API token', () => {
  expect(() =>
    loadConfig({ IMP_DOMAIN: 'imp.example.com', IMP_DNS_PROVIDER: 'cloudflare' }),
  ).toThrow('IMP_DNS_PROVIDER=cloudflare needs IMP_DNS_API_TOKEN or IMP_DNS_API_TOKEN_FILE');
});

test('it refuses the challtestsrv provider without its API URL', () => {
  expect(() =>
    loadConfig({ IMP_DOMAIN: 'imp.example.com', IMP_DNS_PROVIDER: 'challtestsrv', IMP_E2E: '1' }),
  ).toThrow('IMP_DNS_API_URL');
});

test.each(['*.example.com', 'localhost'])(
  'it refuses %s, which is not a domain name it can get a certificate for',
  (domain) => {
    expect(() => loadConfig({ IMP_DOMAIN: domain, IMP_DNS_PROVIDER: 'cloudflare' })).toThrow(
      'domain name',
    );
  },
);

test('it reads the DNS API token file at each use, so the file need not exist at start', () => {
  const config = loadConfig({
    IMP_DOMAIN: 'imp.example.com',
    IMP_DNS_PROVIDER: 'cloudflare',
    IMP_DNS_API_TOKEN_FILE: '/run/imp/dns/token',
  });

  expect(config.https?.dns.token).toStrictEqual({ kind: 'file', path: '/run/imp/dns/token' });
});

test('it refuses both a DNS API token and a token file', () => {
  expect(() =>
    loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN_FILE: '/run/imp/dns/token',
      IMP_DNS_API_TOKEN: 'cf-token',
    }),
  ).toThrow('set IMP_DNS_API_TOKEN or IMP_DNS_API_TOKEN_FILE, not both');
});

test('it reads the token file when the token is set but empty, as an env file sets it', () => {
  const config = loadConfig({
    IMP_DOMAIN: 'imp.example.com',
    IMP_DNS_PROVIDER: 'cloudflare',
    IMP_DNS_API_TOKEN_FILE: '/run/imp/dns/token',
    IMP_DNS_API_TOKEN: '',
  });

  expect(config.https?.dns.token).toStrictEqual({ kind: 'file', path: '/run/imp/dns/token' });
});

test('it warns of a token file without IMP_DOMAIN and leaves HTTPS off', () => {
  const config = loadConfig({ IMP_DNS_API_TOKEN_FILE: '/run/imp/dns/token' });

  expect(config.https).toBeNull();

  expect(config.warnings).toStrictEqual([
    'IMP_DNS_API_TOKEN_FILE is set without IMP_DOMAIN; HTTPS is off and the file is unused',
  ]);
});

test.each([
  '10.1.2.3',
  '100.101.102.103',
  '127.0.0.1',
  '169.254.169.254',
  '172.20.0.5',
  '192.168.1.10',
])('it warns that the internet cannot reach IMP_PUBLIC_IP %s', (ip) => {
  const config = loadConfig({
    IMP_DOMAIN: 'imp.example.com',
    IMP_DNS_PROVIDER: 'cloudflare',
    IMP_DNS_API_TOKEN: 'cf-token',
    IMP_PUBLIC_IP: ip,
  });

  expect(config.warnings).toStrictEqual([
    `IMP_PUBLIC_IP ${ip} is not an internet address; public imps' records point at it, so the internet cannot reach them`,
  ]);
});

test.each(['203.0.113.7', '100.63.255.1', '100.128.0.1', '172.15.0.1', '172.32.0.1', '8.8.8.8'])(
  'it gives no warning for the internet address %s as IMP_PUBLIC_IP',
  (ip) => {
    const config = loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'cf-token',
      IMP_PUBLIC_IP: ip,
    });

    expect(config.warnings).toStrictEqual([]);
  },
);

test('it refuses the challtestsrv provider on a host that is not an e2e host', () => {
  expect(() =>
    loadConfig({
      IMP_DOMAIN: 'imp.test',
      IMP_DNS_PROVIDER: 'challtestsrv',
      IMP_DNS_API_URL: 'http://challtestsrv:8055',
    }),
  ).toThrow('for tests only and needs IMP_E2E=1');
});

test('it reads the challtestsrv provider on an e2e host', () => {
  const config = loadConfig({
    IMP_DOMAIN: 'imp.test',
    IMP_DNS_PROVIDER: 'challtestsrv',
    IMP_DNS_API_URL: 'http://challtestsrv:8055',
    IMP_E2E: '1',
  });

  expect(config.https?.dns.provider).toBe('challtestsrv');
});

test('it refuses a plain http DNS API off loopback', () => {
  expect(() =>
    loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'cf-token',
      IMP_DNS_API_URL: 'http://dns.example.com',
    }),
  ).toThrow('IMP_DNS_API_URL must be https');
});

test.each(['https://dns.example.com', 'http://127.0.0.1:9000'])(
  'it sends the DNS API token to %s',
  (apiUrl) => {
    const config = loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'cf-token',
      IMP_DNS_API_URL: apiUrl,
    });

    expect(config.https?.dns.apiUrl).toBe(apiUrl);
  },
);

test('it refuses a CA file that does not exist, by name', () => {
  expect(() =>
    loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'cf-token',
      IMP_ACME_CA_FILE: '/nonexistent/ca.pem',
    }),
  ).toThrow('IMP_ACME_CA_FILE /nonexistent/ca.pem does not exist');
});
