import { expect, test } from 'bun:test';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import { writeHostTrust } from './write-host-trust';

interface Named {
  readonly name: string;
  readonly url?: string;
}

function setupTest() {
  const calls: string[] = [];

  return {
    calls,
    buildClient: (trusted: readonly { name: string; issuer: string }[]) => ({
      hosts: {
        listTrusted: () => Promise.resolve(trusted),
        trust: (input: Named) => {
          calls.push(`trust ${input.name}${input.url === undefined ? '' : ` at ${input.url}`}`);

          return Promise.resolve({});
        },
        untrust: (input: Named) => {
          calls.push(`untrust ${input.name}`);

          return Promise.resolve({});
        },
      },
    }),
  };
}

test('it trusts a key under a name that no host record holds', async () => {
  const ctx = setupTest();

  await writeHostTrust(ctx.buildClient([]), 'b', buildMockHostKey());

  expect(ctx.calls).toStrictEqual(['trust b']);
});

test('it replaces the record of a name that held another key', async () => {
  const ctx = setupTest();
  const stale = buildMockHostKey();

  await writeHostTrust(
    ctx.buildClient([{ name: 'b', issuer: stale.kid }]),
    'b',
    buildMockHostKey(),
  );

  expect(ctx.calls).toStrictEqual(['untrust b', 'trust b']);
});

test('it replaces the record that holds the same issuer under another name', async () => {
  const ctx = setupTest();
  const key = buildMockHostKey();

  await writeHostTrust(ctx.buildClient([{ name: 'old', issuer: key.kid }]), 'b', key);

  expect(ctx.calls).toStrictEqual(['untrust old', 'trust b']);
});

test('it records the address of the host when it has one', async () => {
  const ctx = setupTest();

  await writeHostTrust(ctx.buildClient([]), 'b', buildMockHostKey(), 'http://10.1.2.3:7070');

  expect(ctx.calls).toStrictEqual(['trust b at http://10.1.2.3:7070']);
});
