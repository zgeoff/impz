# Which credentials the host keeps, and which imp may use which

A secret is a credential that stays on the host. A grant lets one imp use it, through requests that
the credential broker (`features/credential-broker`) completes on their way out. One service owns
both, so every grant has one writer, a copied imp gets its grants in the transaction that creates
it, and a guest never holds a value.

Its users are the credential broker, forks, moves and backups. [Access](./access.md) and
[network policy](./network-policy.md) get single functions through the feature list.

## Giving an imp a secret

```ts
// in the procedure behind grants.add
const refused = await needs.grants.addGrant({
  impID: imp.id,
  secret: 'registry',
  filter: { methods: ['GET'], paths: ['/v2/*'] },

  // the service reads the secret in its transaction, then asks about that generation
  by: (secret) => needs.access.checkGrant(caller, secret),
});
```

```ts
// inside the service: one transaction, in this order
const done = await needs.transact(async (trx) => {
  const secret = await readSecretRef(trx, ask.secret);

  if (secret === null) {
    return buildRefused('NOT_FOUND', `no secret ${ask.secret}`);
  }

  // the caller's rights now, on the imp as it is now; refused for a claimed imp
  const imp = await needs.imps.writeImp(trx, { id: ask.impID, by: ask.by(secret) }, {});

  return isRefused(imp) ? imp : writeGrant(trx, imp, secret, ask); // refuses a clash or a wrong scope
});

if (!isRefused(done)) {
  await applyGrants();
}
```

## The contract

```ts
// services/secrets-and-grants

// A new binding of a secret gets a new generation. A name alone never identifies one.
export interface SecretRef {
  readonly name: string;
  readonly generation: string;
}

// Only the scope varies by kind: "github-app" needs one, and every other kind refuses one.
export type GrantScope = {
  readonly on: 'repositories';
  readonly owner: string;
  readonly repositories: readonly string[] | 'all';
};

export interface Grant {
  readonly secret: SecretRef;
  readonly filter: GrantFilter | null; // methods and paths; null allows the secret's whole host
  readonly scope: GrantScope | null;
}

export interface NewGrant {
  readonly impID: ImpID;
  readonly secret: string;
  readonly filter?: GrantFilter | null; // left out keeps the filter that is there
  readonly scope?: GrantScope;
  readonly by: (secret: SecretRef) => Check;
}

// A grant that a copy did not get.
export interface GrantLeft {
  readonly secret: string;
  readonly why: 'not-grantable' | 'no-secret' | 'clash' | 'other-app' | 'unreadable-limit';
}

export interface Grants {
  readonly part: StoredPart;
  readonly addGrant: (grant: NewGrant) => Promise<Refused | null>;
  readonly removeGrant: (ask: Pick<NewGrant, 'impID' | 'secret' | 'by'>) => Promise<Refused | null>;
  // live ones only: the grant's generation is the secret's
  readonly listGrants: (id: ImpID, trx?: Trx) => Promise<readonly Grant[]>;

  // for network policy: does a live grant of this imp serve the host? Waits for no imp.
  readonly isGranted: (id: ImpID, host: string) => Promise<boolean>;
  // a fork calls it in createImp's "also"
  readonly copyGrants: (
    trx: Trx,
    from: ImpID,
    to: WritableImp,
    mayGrant: (secret: SecretRef) => boolean,
  ) => Promise<readonly GrantLeft[]>;
  // with no proof, so also from a claimed imp; null takes every grant
  readonly dropGrants: (
    trx: Trx,
    imps: readonly ImpID[],
    secrets: readonly string[] | null,
  ) => Promise<void>;
  // Tells the followers, after the commit. The service calls it for its own writes.
  readonly applyGrants: () => Promise<void>;
  // The broker ends what no grant allows any more. Runs with no lock of this service held.
  readonly followGrants: (listener: () => Promise<void>) => () => void;
}

export interface Secrets {
  readonly addSecret: (secret: NewSecret, by: HostCheck) => Promise<SecretStatus | Refused>;
  readonly listSecrets: () => Promise<readonly SecretStatus[]>; // never a value
  readonly refreshSecret: (name: string, by: HostCheck) => Promise<SecretStatus | Refused>;
  readonly removeSecret: (name: string, by: HostCheck) => Promise<Refused | null>;
  readonly readSecretRef: (trx: Trx, name: string) => Promise<SecretRef | null>;
  // definitions with no values; a secret that is here wins
  readonly restoreSecrets: (secrets: readonly SecretDefinition[]) => Promise<readonly string[]>;
  // For the broker, for one request. Reads the grant again each time.
  readonly readCredential: (
    id: ImpID,
    request: OutgoingRequest,
  ) => Promise<Credential | Refused | null>;
  // The far side said 401: may the request go once more with a new credential?
  readonly rejectCredential: (credential: Credential) => Promise<boolean>;
}

type HostCheck = (trx: Trx) => Promise<Refused | null>;

export interface SecretsAndGrantsNeeds {
  readonly imps: Pick<Imps, 'writeImp'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly nowMs: () => number;
  readonly files: SecretFiles; // adapter: a folder that only impd reads
  readonly tokenHost: TokenHost; // adapter: the OAuth and GitHub App calls
}
```

### Its tables and files

| What                          | Kind             | Holds                                                                          |
| ----------------------------- | ---------------- | ------------------------------------------------------------------------------ |
| `secrets`                     | own              | name, kind, rules, variables, generation, and the name of its value file       |
| `secret_file_removals`        | own              | files that a commit replaced, until they are gone                              |
| `grants`                      | per imp, `right` | secret, generation, filter, scope, and the ID of each repository first reached |
| `secrets/` in the data folder | files            | one value each, mode 0600                                                      |

The database holds no value, so a copy of it has none to leave out.

## Copies of an imp

| Copy   | Its grants                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| fork   | rule `also`. The fork calls `copyGrants` in `also` with what [access](./access.md) says its caller may give, and reports each `GrantLeft`. |
| move   | rule `carry`. `write` tries each grant against this host's secret of the same name.                                                        |
| backup | rule `carry`, the same way. Whole-host restores bring the secrets first.                                                                   |

- Every grant lands in the transaction that inserts the imp, so it is there before the first process
  runs, and a kill leaves an imp with its grants or no imp.
- A grant that doesn't fit is left out and reported. It never fails the copy.
- A limit that this host can't read leaves the grant out. It never widens it.
- A scoped grant needs the same GitHub App and permissions on both hosts.
- A host that keeps no grants from the sender takes them off in the same transaction: moves calls
  `dropGrants` with `null` in `also`, and again in the commit that ends its claim, because
  [trust](./host-identity.md) may have changed since.
- A grant that is revoked while the imp moves goes at the target too. The part's `narrow` does it,
  for [rights that go on the way](../core/the-imp.md#rights-that-go-on-the-way).
- A checkpoint restore, a template and an image touch no grant. A grant belongs to the imp, not to
  its disk.

## Rules

- One credential for each host and imp. A second grant whose secret serves the same host is refused,
  whatever the filters say.
- A replaced secret with the same rules keeps its generation and its grants. A new binding must say
  so, gets a new generation, and drops every grant in that commit.
- Removing a secret drops its grants in that commit, also from a moving imp.
- `removeGrant` works on a claimed imp: it reads the imp in its transaction, runs the caller's check
  on it, and takes the row away with `revokeFor`.
- An OAuth or service caller gives and takes no secret.
- The first token for a scope stores the ID of each repository. A name that later leads to another
  ID is refused.
- An empty list of repositories or permissions is refused here. GitHub reads it as everything.
- A GitHub message can name a repository, so it goes to the broker's audit and to the guest that
  asked, never to `listSecrets`.

## Values on disk

1. Write the new file whole: a temporary file, a sync, a rename.
2. Commit the row that names it, with the old file's name in `secret_file_removals`.
3. Remove the old file, then its row.

`beforeImps` finishes step 3 for each stored name that no secret uses. Then it moves every file that
no row names into a folder of its own. It never deletes one: after an older database is put back,
that file can be the only copy.

## Hard case: a refresh token that changes while impd stops

An OAuth provider ends the old refresh token when it answers with a new one. The new one then exists
only in impd's memory.

- Each secret has a queue. A refresh, a replacement and a removal of one secret take turns in it.
- After the answer, the service reads the row again. When the generation or the file changed, it
  drops the answer.
- When the write fails, the service keeps the token and writes it before it calls the provider
  again.
- When impd stops, the service refuses new refreshes and waits up to 40 seconds for one under way,
  before the database closes. The [start and stop page](../core/start-and-stop.md) gives it that
  time.
- No code calls `applyGrants` from inside a queue. A follower waits for requests that may be waiting
  for the same queue, so both would hang.

## What can arrive in the middle

| Event                                                | What happens                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------ |
| impd killed before the commit                        | no secret and no grant; the file is set aside at the next start          |
| impd killed after it                                 | the grant counts from the next request; the broker's memory is new       |
| impd killed between a provider's answer and the file | the token is lost, and the secret asks for a new sign-in                 |
| two clashing grants at once                          | one is made, the other refused                                           |
| a revoke during a request                            | the request under way may end; the next is refused, and websockets close |
| a claimed imp                                        | adding is refused with the claim's words; taking away works              |
| the first token of a scope for a claimed imp         | refused, because the repository IDs can't be stored                      |

## Today's behaviour

| Behaviour                                           | Here                                        | Held by                                                                               |
| --------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------- |
| the caller is read first in the grant's transaction | kept                                        | `#createCheckedGrant reads the caller first in the transaction that writes the grant` |
| one of two clashing grants wins                     | kept                                        | `it makes exactly one of two clashing grants made at once, and refuses the other`     |
| pinned repository IDs survive a restart and a fork  | kept                                        | `it keeps the pins of a grant that a fork copies`                                     |
| an unnamed file is set aside                        | kept                                        | `it keeps aside a value no row of an older database names`                            |
| a failed write of a new token is tried again        | kept                                        | `it keeps a result it could not write and sends its rotated token on the next call`   |
| a timer calls the followers, every 60 s             | kept, as a plain loop                       | the builder writes one                                                                |
| a fork's grants come after the fork                 | changed: in the transaction that creates it | the builder writes one                                                                |
| taking a grant from a moving imp is refused         | changed: it works                           | the builder writes one                                                                |
| a backup holds grants of an old generation          | changed: live ones only                     | the builder writes one                                                                |

## What holds each boundary

| Boundary                                       | Held by                                                   | What that can't see                      |
| ---------------------------------------------- | --------------------------------------------------------- | ---------------------------------------- |
| nobody else writes a grant                     | a type: only this service opens `grants`                  | nothing known                            |
| no value leaves the host in an answer or a log | a test that searches answers, errors, logs and audit rows | a new way out that the test doesn't read |
| no `applyGrants` inside a queue                | a check that throws when it runs                          | nothing known                            |

## Builder decides

- how the kinds share code, and how tokens are kept in memory
- the timings of a refresh, which move as they are
- the JSON of the part, with `parse` for older forms

## Designer's calls

- The service gives the broker a finished credential. Turned down: the broker reading secrets and
  making tokens, which would put half of each kind in two places.
- Followers are awaited, so a revoke answers after the old connections have ended. A follower that
  throws is logged, and the revoke still stands.
- The first token of a scope needs an unclaimed imp. An imp is claimed and running only for the
  moment before a move stops it.
- A kill between a provider's answer and the file loses that sign-in. The secret says `needs_login`,
  and an operator signs in again. This risk is accepted.

## Build steps

1. Move secrets, their files, token refresh and grants into `services/secrets-and-grants`, changing
   nothing.
2. Put `readCredential` between the service and the broker, and turn the broker's cleaning into a
   follower.
3. Open the tables through `openTables`, with `grants` as a right.
4. Turn the move and backup lists into the part. Move the fork's copy into `also`, and delete the
   copy after the fork.

## Done when

- [ ] `it gives a fork its grants before its first process runs`
- [ ] `it leaves no fork without its grants when impd is killed at any write`
- [ ] `it reports a grant that this host has no secret for, and still creates the imp`
- [ ] `it leaves out a grant whose limit it can't read`
- [ ] `it takes a grant from an imp that a move has claimed`, and the target has none after the move
- [ ] `it drops every grant of a rebound secret in one commit`
- [ ] `it stores a rotated refresh token before stop closes the database`
- [ ] `it throws when grants are applied inside a secret's queue`
- [ ] `it puts no secret value in an answer, error, log line or audit row`
