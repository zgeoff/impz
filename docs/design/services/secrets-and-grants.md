# Which credentials the host keeps, and which imp may use which

A secret is a credential that stays on the host. A grant lets one imp use it, through requests that
the credential broker ([`features/credential-broker`](../features/credential-broker.md)) completes
on their way out. One service owns both, so every grant has one writer, and a copied imp gets its
grants in the transaction that creates it. A guest never holds a value.

[Access](./access.md) and [network policy](./network-policy.md) get single functions through the
feature list.

## Giving an imp a secret

```ts
// in the procedure behind grants.add
const refused = await grants.addGrant({
  impID: call.impID,
  secret: 'registry',
  filter: { methods: ['GET'], paths: ['/v2/*'] },

  // checks the caller on the imp, and then on the secret that the service read
  by: call.byGrant,
});
```

```ts
// inside the service: one transaction, in this order
const done = await deps.transact(async (trx) => {
  // first the caller's rights on the imp, as both are now; refused for a claimed imp
  const imp = await deps.imps.writeImp(trx, { id: ask.impID, by: ask.by.imp }, {});

  if (isRefused(imp)) {
    return imp;
  }

  const secret = await readSecretRef(trx, ask.secret);

  if (secret === null) {
    return buildRefused('NOT_FOUND', `no secret ${ask.secret}`);
  }

  if (ask.generation !== undefined && ask.generation !== secret.generation) {
    return buildRefused('CONFLICT', `secret ${ask.secret} was bound again: read it, then grant it`);
  }

  // then whether the caller may give this generation of it
  const refused = await ask.by.secret(secret)(trx, imp);

  return refused ?? writeGrant(trx, imp, secret, ask); // refuses a clash or a wrong scope
});

if (!isRefused(done)) {
  await applyGrants();
}
```

## The contract

The types are in
[`contract/services/secrets-and-grants.ts`](../contract/services/secrets-and-grants.ts). One object
is `Grants`, `Secrets` and a part of the feature list.

| Who uses it                                           | For what                                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [credential broker](../features/credential-broker.md) | `listVariables`, `isGranted`, `readCredential`, `rejectCredential`, `followGrants` |
| [forks](../features/forks.md)                         | `copyGrants`, which answers what it left as the core's `Left`                      |
| [moves](../features/moves.md)                         | `dropGrants`, for a sender whose grants this host doesn't keep                     |
| [backups](../features/backups.md)                     | `hostPart`: the definitions of secrets, with no value; a secret that is here wins  |
| [access](./access.md)                                 | `readSecretRef`, `dropGrants`, `applyGrants`                                       |

This service answers `grants.*` and `secrets.*` itself. It needs nothing from the access service:
the API server builds the caller's check, and hands it to each procedure with the call.

### Its tables and files

| What                          | Kind             | Holds                                                                          |
| ----------------------------- | ---------------- | ------------------------------------------------------------------------------ |
| `secrets`                     | own              | name, kind, rules, variables, generation, and the name of its value file       |
| `secret_file_removals`        | own              | files that a commit replaced, until they are gone                              |
| `grants`                      | per imp, `right` | secret, generation, filter, scope, and the ID of each repository first reached |
| `secrets/` in the data folder | files            | one value each, mode 0600                                                      |

The service calls `deps.openTables<GrantTables, 'grants'>` with the generated row types. Only
`grants` allows [revocation without a proof](../core/holding-an-imp.md#what-a-write-proof-allows).
The database stores no secret values.

## Copies of an imp

| Copy   | Its grants                                                                                                                              |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| fork   | rule `silent`. The fork calls `copyGrants` in `also` with what [access](./access.md) says its caller may give, and reports each `Left`. |
| move   | rule `carry`. `write` tries each grant against this host's secret of the same name.                                                     |
| backup | rule `carry`, the same way. Whole-host restores bring the secrets first.                                                                |

- Every grant lands in the transaction that inserts the imp, so it is there before the first process
  runs, and a kill leaves an imp with its grants or no imp.
- A grant that doesn't fit is left out and reported. It never fails the copy.
- When an older form of a copy holds a limit that this host can't read, the grant is left out, and
  never widened. A copy in the current form that has an unknown field is
  [refused whole](../core/the-imp.md#a-copy-is-a-stored-format).
- A scoped grant needs the same GitHub App and permissions on both hosts.
- A host that keeps no grants from the sender takes them off in the same transaction: moves calls
  `dropGrants` with `null` in `also`, and again in the commit that ends its claim, because
  [trust](../features/moves.md) may have changed since.
- A grant that is revoked while the imp moves goes at the target too. The part's `narrow` does it,
  for [rights that go on the way](../core/the-imp.md#rights-that-go-on-the-way).
- A checkpoint restore, a template and an image touch no grant. A grant belongs to the imp, not to
  its disk.

## Rules

- An imp has at most one credential for each host. A second grant whose secret serves the same host
  is refused, whatever the filters say.
- A replaced secret with the same rules keeps its generation and its grants. A new binding must say
  so, gets a new generation, and drops every grant in that commit.
- Removing a secret drops its grants in that commit, also from a moving imp.
- `removeGrant` works on a claimed imp: it reads the imp in its transaction with `readImp`, runs
  `by.imp` on it and then `by.secret` on the generation that the grant has, and takes the row away
  with `revokeFor`.
- A rule with `wantsIdentity` is refused while `isIdentityOn` is false, and the refusal names
  `IMP_IDENTITY_ISSUER`.
- An OAuth or service caller gives and takes no secret.
- The first token for a scope stores the ID of each repository. A name that later leads to another
  ID is refused.
- A caller that names the `generation` it means is refused with `CONFLICT` when the secret has
  another one by now.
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

| Behaviour                                                        | Here                                        | Held by                                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| the caller is read before the secret, in the grant's transaction | kept                                        | `#addGrant reads the caller before the secret, in the transaction that writes the grant` |
| one of two clashing grants wins                                  | kept                                        | `it makes exactly one of two clashing grants made at once, and refuses the other`        |
| pinned repository IDs survive a restart and a fork               | kept                                        | `it keeps the pins of a grant that a fork copies`                                        |
| an unnamed file is set aside                                     | kept                                        | `it keeps aside a value no row of an older database names`                               |
| a failed write of a new token is tried again                     | kept                                        | `it keeps a result it could not write and sends its rotated token on the next call`      |
| a timer calls the followers, every 60 s                          | kept, as a plain loop                       | `it calls the followers every 60 s, also when no grant changed`                          |
| a fork's grants come after the fork                              | changed: in the transaction that creates it | `it gives a fork its grants before its first process runs`                               |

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

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] `it refuses a grant that names an older binding of the secret` in
      `services/secrets-and-grants/grants/create-grants.test.ts`
- [x] `it refuses to take off a secret that the caller may not give` in
      `services/secrets-and-grants/grants/create-grants.test.ts`
- [x] `it gives a fork its grants before its first process runs` in
      `features/forks/create-forks.test.ts`
- [x] No fork is left without its grants when impd is killed at any write: the rows of
      `it leaves the $source source as it was, and a whole fork with its grants or none, when impd is killed at point $point`,
      and the rows of the tests for a sleeping source and a memory fork, in
      `features/forks/create-forks.test.ts`
- [x] A grant that this host has no secret for is reported, and the imp is still created:
      `#restoreBackup regrants a restored imp by name and skips a secret that is gone` in
      `features/backups/create-backup-service.test.ts`
- [x] `#restoreBackup leaves out a grant whose limit it can't read, and keeps the others` in
      `features/backups/create-backup-service.test.ts`
- [x] `it takes a grant from an imp that a move has claimed` in
      `services/secrets-and-grants/grants/create-grants.test.ts`
- [x] The target has no grant that was taken from the imp while it moved. Until a move in the new
      form can `narrow` a copy, the source ends a move when a grant was taken during it, and keeps
      the imp:
      `it drops a staged copy after losing the reply to an accept that found a revoked grant` in
      `imp-ops/moves/create-set-move-receive.test.ts`
- [x] `it drops every grant of a rebound secret in one commit` in
      `services/secrets-and-grants/storage/upsert-secret.test.ts`
- [x] A rotated refresh token is stored before a stop closes the database:
      `it answers stop only once a refresh that checks its caller has stored the rotated token` in
      `services/secrets-and-grants/oauth/oauth-refresher.test.ts` and
      `it keeps the database open for a refresh that outlives its deadline` in
      `impd/stop-impd.test.ts`
- [x] `it throws when grants are applied inside a secret's queue` in
      `services/secrets-and-grants/create-secrets-and-grants.test.ts`
- [x] No secret value is in an answer, an error, a log line or an audit row:
      `it puts no secret value in an answer, error, log line or audit row` in
      `services/secrets-and-grants/create-secrets-and-grants-part.test.ts`
