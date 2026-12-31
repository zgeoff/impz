import type { Grant, GrantFilter, GrantNotCopied, GrantScope } from '@impz/api';
import type { SecretRef } from '../../../api/types';
import type { CopyPath } from '../../../core/definition/define-copy-part';
import type { Refused } from '../../../core/tables/refused';
import type { ImpID, Trx } from '../../../core/tables/types';
import type { Check } from '../../../core/write-imp/ask';
import type { WritableImp } from '../../../core/write-imp/imp';
import type { ClaimToken, RepoPin } from '../../../platform/db/types';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { ScopedGrant } from '../../../platform/secrets/scoped-grant-schema';
import type { GrantBinding } from './pick-scope-for-grant';

// The service runs both in the transaction of the write: the caller's rights on the imp first, and
// then its right to give the generation of the secret that the service read there.
interface GrantCheck {
  readonly imp: Check;
  readonly secret: (secret: SecretRef) => Check;
}

export interface GrantRef {
  readonly impID: ImpID;
  readonly secret: string;
  readonly by: GrantCheck;
}

export interface WantedGrant {
  // null clears the grant's filter; left out keeps it
  readonly filter?: GrantFilter | null | undefined;

  // the repos a github-app grant covers; granting again replaces them
  readonly scope?: GrantScope | undefined;

  // refuses a scoped grant when the secret's client ID or permission set differs
  readonly binding?: Readonly<GrantBinding> | undefined;

  // the repo IDs a copied grant had seen under that binding
  readonly repoPins?: readonly RepoPin[] | null | undefined;
}

export interface NewGrant extends GrantRef, Pick<WantedGrant, 'filter' | 'scope'> {
  // the binding that the caller means: CONFLICT when the secret has another by now
  readonly generation?: string | undefined;
}

export interface WrittenGrant {
  readonly generation: string;
  readonly scope: GrantScope | null;
}

// An imp's grants as a copy carries them. The first two lists are the ones that an impd from before
// scopes reads, and hold no grant of a github-app secret.
export interface CopiedGrants {
  readonly grants: readonly string[];
  readonly filteredGrants: readonly {
    readonly secret: string;

    // null for a filter that this impd can't read
    readonly filter: GrantFilter | null;
  }[];
  readonly scopedGrants: readonly ScopedGrant[];
}

export interface ForkGrantsReport {
  readonly notCopied: readonly GrantNotCopied[];

  // why the fork has none of its source's grants; null when they were copied
  readonly error: string | null;
}

export interface SkippedGrant {
  readonly secret: string;
  readonly reason: string;
}

export interface DroppedGrant {
  readonly impID: ImpID;
  readonly secret: string;
}

export interface SeenRepo {
  readonly fullName: string;
  readonly id: number;
}

export type RepoPinOutcome =
  | { readonly kind: 'pinned' }
  | { readonly kind: 'moved'; readonly fullName: string }
  | { readonly kind: 'blocked'; readonly message: string }
  | { readonly kind: 'gone' };

export interface PinnedGrant {
  readonly impId: string;
  readonly secretName: string;
  readonly generation: string;
  readonly scope: Readonly<GrantScope>;
}

export interface Grants {
  readonly addGrant: (grant: NewGrant) => Promise<Refused | null>;

  // works on a claimed imp too
  readonly removeGrant: (grant: GrantRef) => Promise<Refused | null>;

  // live ones only: the grant's generation is the secret's
  readonly listGrants: (id: ImpID, trx?: Trx) => Promise<readonly Grant[]>;

  // the same grants by name alone, so a filter that can't be read hides none of them
  readonly listGrantNames: (id: ImpID) => Promise<readonly string[]>;

  // for the transaction that creates a fork
  readonly copyGrants: (
    trx: Trx,
    from: ImpID,
    to: WritableImp,
    mayGrant: (secret: SecretRef) => boolean,
  ) => Promise<readonly GrantNotCopied[]>;

  // with no proof, so also from a claimed imp; null takes every grant
  readonly dropGrants: (
    trx: Trx,
    imps: readonly ImpID[],
    secrets: readonly string[] | null,
  ) => Promise<readonly DroppedGrant[]>;

  // what a move or a backup carries by the rule for its path; null for a path that brings none
  readonly readCopied: (path: CopyPath, id: ImpID, trx?: Trx) => Promise<CopiedGrants | null>;

  // tries each grant against this host's secret of the same name
  readonly writeCopied: (
    trx: Trx,
    imp: WritableImp,
    copied: Readonly<CopiedGrants>,
  ) => Promise<readonly SkippedGrant[]>;

  // whether the imp still has each grant of a copy, at least as wide
  readonly probeCopied: (trx: Trx, id: ImpID, copied: Readonly<CopiedGrants>) => Promise<boolean>;

  // Stores the ID of each repository that a grant first reaches, and refuses another one later.
  readonly checkRepoPins: (
    grant: Readonly<PinnedGrant>,
    seen: readonly SeenRepo[],
  ) => Promise<RepoPinOutcome>;

  // tells the followers, after the commit
  readonly applyGrants: () => Promise<void>;

  // the listener is waited for, with no lock of this service held
  readonly followGrants: (listener: () => Promise<void>) => () => void;
}

export interface ImpGrants extends Pick<Grants, 'readCopied'> {
  // For the transaction that inserts the imp; the token is that of its claim. Answers what this
  // host refuses.
  readonly writeCopied: (
    trx: ImpTransaction,
    impID: string,
    copied: Readonly<CopiedGrants>,
    token?: ClaimToken,
  ) => Promise<readonly SkippedGrant[]>;

  // takes every grant of an imp that never ran here, and answers the names of their secrets
  readonly dropCopied: (trx: ImpTransaction, impID: string) => Promise<readonly string[]>;

  // whether the imp still has each grant that a move offered, at least as wide
  readonly probeOffer: (
    trx: ImpTransaction,
    impID: string,
    offered: Readonly<CopiedGrants>,
  ) => Promise<boolean>;
}
