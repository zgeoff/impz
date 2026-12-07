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
    list: os.hosts.list.handler(async () => {
      const records = await deps.trust.listIssuers();

      return Promise.all(records.map((record) => readTrustedHost(record)));
    }),
    trust: os.hosts.trust.handler(async (context) => {
      context.context.auditDetail.value = `${context.input.name} ${context.input.key.kid}`;

      const added = await deps.trust.addIssuer(
        { name: context.input.name, key: context.input.key },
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
    createdAt: record.createdAt,
  };
}
