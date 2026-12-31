import { readHostKeyThumbprint } from '@impz/api';
import type { TrustedHost } from '@impz/api';
import type { Handlers } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { TrustBundle } from './trust/create-trust-bundle';
import { parsePeerOrigin } from './trust/parse-peer-origin';
import type { HostSelf, TrustedIssuer } from './trust/types';

interface MoveDeps {
  readonly trust: Pick<TrustBundle, 'listIssuers' | 'addIssuer' | 'removeIssuer'>;
  readonly readSelf: () => HostSelf;

  // whether a move may dial an address: one on the tailnet, or in the range that tests set
  readonly isPeerAddress: (address: string) => boolean;
}

export function createMoves(deps: MoveDeps) {
  const listTrusted = async () => {
    const issuers = await deps.trust.listIssuers();

    return Promise.all(issuers.map((issuer) => readTrustedHost(issuer)));
  };

  const procedures: Handlers<'moves'> = {
    hosts: {
      readKey: async () => {
        const self = deps.readSelf();

        return { ...self, thumbprint: await readHostKeyThumbprint(self.key) };
      },
      checkTrust: async (input) => {
        const hosts = await listTrusted();

        return { trust: pickTrust(hosts, input) };
      },
      listTrusted,
      trust: async (input, call) => {
        call.recordDetail(`${input.name} ${input.key.kid}`);

        const url = input.url === undefined ? null : parsePeerOrigin(input.url, deps.isPeerAddress);

        if (isRefused(url)) {
          return url;
        }

        const added = await deps.trust.addIssuer(
          { name: input.name, key: input.key, url, isGrantsKept: input.isGrantsKept ?? false },
          call.by,
        );

        return isRefused(added) ? added : readTrustedHost(added);
      },
      untrust: async (input, call) => {
        call.recordDetail(input.name);

        const refused = await deps.trust.removeIssuer(input.name, call.by);

        return refused ?? {};
      },
    },
  };

  return { name: 'moves', procedures } as const;
}

async function readTrustedHost(issuer: TrustedIssuer): Promise<TrustedHost> {
  const thumbprints = await Promise.all(issuer.keys.map((key) => readHostKeyThumbprint(key)));

  return { ...issuer, thumbprints };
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
