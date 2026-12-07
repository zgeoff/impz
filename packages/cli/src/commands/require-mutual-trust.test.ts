import { expect, test } from 'bun:test';
import { buildMockSystemInfo } from '@impz/api/test-utils/build-mock-system-info';
import { UsageError } from '../cli/usage-error';
import { requireMutualTrust } from './require-mutual-trust';

function setupTest() {
  const issuerA = `host:${'a'.repeat(32)}`;
  const issuerB = `host:${'b'.repeat(32)}`;
  const info = buildMockSystemInfo();

  const buildHost = (issuer: string, trusts: readonly string[], isSigning: boolean) => {
    const features = { sessionOffsets: true, leases: true, signedMoves: isSigning };

    return {
      hosts: {
        readKey: () => Promise.resolve({ issuer }),
        list: () => Promise.resolve(trusts.map((trusted) => ({ issuer: trusted }))),
      },
      system: {
        features: () => Promise.resolve({ version: info.version, features }),
        info: () => Promise.resolve(info),
      },
    };
  };

  return {
    issuerA,
    issuerB,
    buildSource: (trusts: readonly string[], isSigning = true) =>
      buildHost(issuerA, trusts, isSigning),
    buildTarget: (trusts: readonly string[], isSigning = true) =>
      buildHost(issuerB, trusts, isSigning),
  };
}

test('it returns the issuer of each host when each trusts the other', async () => {
  const ctx = setupTest();

  const issuers = await requireMutualTrust({
    from: ctx.buildSource([ctx.issuerB]),
    to: ctx.buildTarget([ctx.issuerA]),
    fromHost: 'a',
    toHost: 'b',
  });

  expect(issuers).toStrictEqual({ source: ctx.issuerA, target: ctx.issuerB });
});

test('it names the command that makes the source trust the target when it does not', async () => {
  const ctx = setupTest();

  const checking = requireMutualTrust({
    from: ctx.buildSource([]),
    to: ctx.buildTarget([ctx.issuerA]),
    fromHost: 'a',
    toHost: 'b',
  });

  expect(checking).rejects.toThrowWithMessage(
    UsageError,
    /^a and b must trust each other before a move; nothing was changed\. Compare the thumbprints each command prints, then run:\n {2}impz --host b host key \| impz --host a host trust b --key -$/u,
  );

  await Promise.allSettled([checking]);
});

test('it names both commands when neither host trusts the other', async () => {
  const ctx = setupTest();

  const checking = requireMutualTrust({
    from: ctx.buildSource([]),
    to: ctx.buildTarget([]),
    fromHost: 'a',
    toHost: 'b',
  });

  expect(checking).rejects.toThrow(
    /impz --host b host key \| impz --host a host trust b --key -\n {2}impz --host a host key \| impz --host b host trust a --key -/u,
  );

  await Promise.allSettled([checking]);
});

test('it refuses a target whose impd signs no move request, and names the host', async () => {
  const ctx = setupTest();

  const checking = requireMutualTrust({
    from: ctx.buildSource([ctx.issuerB]),
    to: ctx.buildTarget([ctx.issuerA], false),
    fromHost: 'a',
    toHost: 'b',
  });

  expect(checking).rejects.toThrowWithMessage(
    UsageError,
    'b signs no move request: upgrade its impd before a move; nothing was changed',
  );

  await Promise.allSettled([checking]);
});
