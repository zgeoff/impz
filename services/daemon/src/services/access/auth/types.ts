import type { Principal, RequestFacts } from '../../../api/types';
import type { TailnetIdentities } from './create-tailnet-identities';
import type { KnownHosts } from './is-allowed-ambient-request';
import type { TokenStore } from './token-store';

// `absent`: this way in was not tried, so the next one is. `refused`: it was tried and failed,
// which stops the chain. `principal`: it proved who is calling.
export type AuthAnswer =
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'principal'; readonly principal: Principal };

// One kind of credential. A feature adds the ones that it owns, such as the dashboard's session.
export interface WayIn {
  readonly on: readonly RequestFacts['listener'][];
  readonly authenticate: (request: RequestFacts) => Promise<AuthAnswer>;
}

export interface CallerSources {
  readonly tokens: Pick<TokenStore, 'authenticate'>;
  readonly waysIn: readonly WayIn[];
  readonly now: () => number;

  readonly tailnet: {
    readonly identities: TailnetIdentities;
    readonly knownHosts: KnownHosts;
  } | null;
}

// A new generation means that the secret was rebound; none means that it was deleted.
export type ReadGeneration = (secret: string) => Promise<string | undefined>;

export interface SshPublicKey {
  readonly type: string;
  readonly blob: Buffer;
  readonly comment: string;
  readonly verify: (data: Buffer, signature: Buffer, hashAlgo: string | undefined) => boolean;
}

interface OpaqueToken {
  readonly id: string;
  readonly secret: string;
}

export interface CredentialTools {
  readonly hashSecret: (secret: string) => Buffer;
  readonly isSameDigest: (left: Uint8Array, right: Uint8Array) => boolean;
  readonly mintOpaqueToken: (prefix: string) => OpaqueToken & { readonly text: string };
  readonly parseOpaqueToken: (prefix: string, text: string) => OpaqueToken | null;

  // what is wrong with a line that is no public key
  readonly parsePublicKey: (line: string) => SshPublicKey | string;
  readonly formatKeyFingerprint: (blob: Buffer) => string;
}
