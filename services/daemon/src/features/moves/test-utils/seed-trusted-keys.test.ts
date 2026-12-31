import { expect, onTestFinished, test } from 'bun:test';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { seedTrustedKeys } from './seed-trusted-keys';

test('it changes the stored keys of the named host only', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const kept = buildMockHostKey();

  await harness.client.hosts.trust({ name: 'amber', key: kept });
  await harness.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });

  await seedTrustedKeys(harness, 'cobalt', '[]');

  const rows = await harness.db
    .selectFrom('trusted_issuers')
    .select(['name', 'keys'])
    .orderBy('name')
    .execute();

  expect(rows).toStrictEqual([
    { name: 'amber', keys: JSON.stringify([kept]) },
    { name: 'cobalt', keys: '[]' },
  ]);
});
