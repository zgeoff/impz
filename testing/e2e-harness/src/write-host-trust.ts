import type { HostKey } from '@impz/api';

interface TrustRecord {
  readonly name: string;
  readonly issuer: string;
}

interface TrustInput {
  readonly name: string;
  readonly key: HostKey;
  readonly url?: string;
}

// the part of an impd client that a host's trust needs
export interface TrustWriter {
  readonly hosts: {
    readonly listTrusted: () => Promise<readonly TrustRecord[]>;
    readonly trust: (input: TrustInput) => Promise<unknown>;
    readonly untrust: (input: Pick<TrustInput, 'name'>) => Promise<unknown>;
  };
}

// Makes a host trust a key under a name. A host whose data a run wiped has a new key under the
// same name, so the old record goes first. A move over a set needs the address of the host
// that the record names.
export async function writeHostTrust(
  client: TrustWriter,
  name: string,
  key: HostKey,
  url?: string,
): Promise<void> {
  const trusted = await client.hosts.listTrusted();

  for (const record of trusted) {
    if (record.name === name || record.issuer === key.kid) {
      await client.hosts.untrust({ name: record.name });
    }
  }

  await client.hosts.trust({ name, key, ...(url !== undefined && { url }) });
}
