import { readHostKeyThumbprint } from '@impz/api';
import type { TrustedHost } from '@impz/api';
import type { TrustedIssuerRecord } from '../platform/db/list-trusted-issuers';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

export function createHostRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    readKey: os.hosts.readKey.handler(async () => {
      const key = deps.trust.self.key;

      return {
        issuer: deps.trust.self.issuer,
        key,
        thumbprint: await readHostKeyThumbprint(key),
      };
    }),
    checkTrust: os.hosts.checkTrust.handler(async (context) => {
      const records = await deps.trust.listIssuers();
      const hosts = await Promise.all(records.map((record) => readTrustedHost(record)));

      return { trust: pickTrust(hosts, context.input) };
    }),
    listTrusted: os.hosts.listTrusted.handler(async () => {
      const records = await deps.trust.listIssuers();

      return Promise.all(records.map((record) => readTrustedHost(record)));
    }),
    trust: os.hosts.trust.handler(async (context) => {
      context.context.auditDetail.value = `${context.input.name} ${context.input.key.kid}`;

      const url =
        context.input.url === undefined ? null : deps.moves.requirePeerUrl(context.input.url);

      const added = await deps.trust.addIssuer(
        {
          name: context.input.name,
          key: context.input.key,
          url,
          isGrantsKept: context.input.isGrantsKept ?? false,
        },
        context.context.requireLive,
      );

      return readTrustedHost(added);
    }),
    untrust: os.hosts.untrust.handler(async (context) => {
      context.context.auditDetail.value = context.input.name;

      await deps.trust.removeIssuer(context.input.name, context.context.requireLive);

      return {};
    }),
  };
}

async function readTrustedHost(record: Readonly<TrustedIssuerRecord>): Promise<TrustedHost> {
  const thumbprints = await Promise.all(record.keys.map((key) => readHostKeyThumbprint(key)));

  return {
    name: record.name,
    issuer: record.issuer,
    kind: record.kind,
    keys: record.keys,
    thumbprints,
    url: record.url,
    isGrantsKept: record.isGrantsKept,
    createdAt: record.createdAt,
  };
}

// `other-key` when the issuer is trusted here, but under a key whose thumbprint differs
function pickTrust(
  hosts: readonly TrustedHost[],
  asked: Readonly<{ issuer: string; thumbprint: string }>,
): 'trusted' | 'unknown' | 'other-key' {
  const known = hosts.find((host) => host.issuer === asked.issuer);

  if (known === undefined) {
    return 'unknown';
  }

  return known.thumbprints.includes(asked.thumbprint) ? 'trusted' : 'other-key';
}
