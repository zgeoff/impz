import { expect, onTestFinished, test } from 'bun:test';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readTrustedIssuer, readTrustedIssuerByName } from './read-trusted-issuer';

test('it reads a trusted host by its issuer and by its name, and null for one that is not trusted', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const key = buildMockHostKey();

  const trusted = await harness.client.hosts.trust({
    name: 'cobalt',
    key,
    url: 'http://100.64.0.7:7070',
    isGrantsKept: true,
  });

  const record = {
    issuer: key.kid,
    kind: 'host' as const,
    name: 'cobalt',
    keys: [key],
    url: 'http://100.64.0.7:7070',
    isGrantsKept: true,
    createdAt: trusted.createdAt,
  };

  const reads = {
    byIssuer: await readTrustedIssuer(harness.db, key.kid),
    byName: await readTrustedIssuerByName(harness.db, 'cobalt'),
    otherIssuer: await readTrustedIssuer(harness.db, 'host:ffffffffffffffffffffffffffffffff'),
    otherName: await readTrustedIssuerByName(harness.db, 'copper'),
  };

  expect(reads).toStrictEqual({
    byIssuer: record,
    byName: record,
    otherIssuer: null,
    otherName: null,
  });
});
