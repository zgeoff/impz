# Who is calling, and may they do this

Every way into impd finds one caller, one pure function decides what that caller may do, and the
same decision runs again in the transaction that writes. So when a token is removed while its call
waits for an imp, that call writes nothing. The service hands its decision to the core as a `Check`,
and no other part learns the access rules.

The imps API, commands, SSH, tunnels, leases, moves and the MCP server all check a caller here.

## A call, checked twice

The [API server](../core/public-api.md#answering-it) does this for each procedure, and hands the
feature the finished `Check` as `call.by`. A plain route does it by hand:

```ts
// behind a route that stops an imp
async function stopImp(deps: StopDeps, request: RequestFacts, ref: ImpID | ImpName) {
  const caller = await deps.access.findCaller(request);

  if (isRefused(caller)) {
    return caller;
  }

  const seen = await deps.imps.readImp(ref);

  if (seen === null || seen.claim?.isHidden === true) {
    return buildRefused('NOT_FOUND', 'Imp not found.');
  }

  // answers at once, before anything waits
  const refused = deps.access.decideImp(caller, seen, { scope: 'exec' });

  if (refused !== null) {
    return refused;
  }

  // the same decision again, on the caller and the imp as they are after the wait
  const by = deps.access.checkImp(caller, { scope: 'exec' });

  return deps.imps.withImp({ id: seen.id, by, signal: caller.ended }, (held) =>
    held.stop({ how: 'asked', why: 'api', isGraceful: true }),
  );
}
```

The first look gives a fast answer and picks the imp by ID. The second one counts. The
[holds page](../core/holding-an-imp.md) says when the core runs a `Check`.

## The contract

[Current behaviour](../../../services/daemon/src/services/access/DESIGN.md) says what the service
does now. The `Access` type that the other pages build on is in
[`contract/services/access.ts`](../contract/services/access.ts). impd builds an
[`Access` object](../../../services/daemon/src/services/access/types.ts) for the API server and for
events and operations. Its calls still take a principal, and these functions do the work of the
contract:

| Call                                              | For                                                                                                         | Now                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `findCaller`                                      | who is behind a request                                                                                     | [`authenticate`](../../../services/daemon/src/services/access/auth/authenticate.ts)                                                                                                                                                                                                        |
| `findKeyCaller`                                   | who is behind an SSH key                                                                                    | [login keys](../../../services/daemon/src/services/access/auth/login-keys.ts)                                                                                                                                                                                                              |
| `decideImp`                                       | a decision on the name, project, labels and owner                                                           | [`decide`](../../../services/daemon/src/services/access/principal/decide.ts)                                                                                                                                                                                                               |
| `checkImp`, `checkGrant`, `checkHost`, `checkAny` | the same decision as a `Check`, for the write; `checkAny` is for a call that touches no imp, such as a list | [`call.by`](../../../services/daemon/src/services/access/build-checked-call.ts), for a procedure                                                                                                                                                                                           |
| `checkCreate`                                     | "manage" on an imp with the new imp's name, project and labels                                              | [a decision in the write](../../../services/daemon/src/imps/imps/create-imp-record.ts), with no `Check`                                                                                                                                                                                    |
| `checkImage`                                      | the decision for an image that is added or pinned, on the name and the ref that the caller asked for        | [`call.by`](../../../services/daemon/src/services/access/build-checked-call.ts), for a procedure                                                                                                                                                                                           |
| `readGrantable`                                   | which secrets a copy may bring: all for a caller with full rights, none for anyone else                     | [`findForkAuthority`](../../../services/daemon/src/services/access/principal/find-fork-authority.ts)                                                                                                                                                                                       |
| `canSee`, `canSeeRow`, `couldReach`               | lists, events, and errors that name other imps                                                              | [`isImpVisible`](../../../services/daemon/src/services/access/principal/is-imp-visible.ts), [`readAuditFilter`](../../../services/daemon/src/services/access/audit/read-audit-filter.ts), [`buildNamedAttributes`](../../../services/daemon/src/services/access/build-named-attributes.ts) |
| `addWayIn`                                        | the features that own other credentials                                                                     | [the caller lookup](../../../services/daemon/src/services/access/create-caller-lookup.ts), one for each listener                                                                                                                                                                           |
| `endCredential`                                   | the end of what a credential opened                                                                         | [revocations](../../../services/daemon/src/services/access/auth/revocations.ts)                                                                                                                                                                                                            |
| `tokens`                                          | a token's principal, for sign-in                                                                            | [the token store](../../../services/daemon/src/services/access/auth/token-store.ts)                                                                                                                                                                                                        |
| `hostPart`                                        | the hashes and rights of tokens, for a [backup of the whole host](../features/backups.md)                   | nothing                                                                                                                                                                                                                                                                                    |

`dropGrants` and its two neighbours are the only way this service reaches a grant. It also answers
`tokens.*` and `audit.calls`: create, list, update and remove a token, and bind and unbind a key.

### Its tables

| Table            | Kind            | Holds                                                                          |
| ---------------- | --------------- | ------------------------------------------------------------------------------ |
| `tokens`         | own             | the hash of each secret, the grants, the secrets it may give, the image prefix |
| `token_ssh_keys` | own             | one row for each bound key, at most 16 for a token                             |
| `api_audit`      | own, `outlives` | the newest 10,000 calls; a removed imp's rows still name it                    |

No column is marked secret. A backup needs the hashes, because a restored host accepts the tokens
that its callers still have.

## The decision

- `decide(principal, need, nowMs)` is pure. It reads no table and no clock, and every method above
  ends in it.
- The decision covers a host, an imp, a new imp, an image and a grant of a secret.
  [`features/moves`](../features/moves.md) owns the rules for a move's ticket.
- Creating an imp on an existing private network requires host-wide `manage` because the new imp can
  reach other imps on that network.
- Joining or leaving a private network after an imp exists requires `manage` on that imp.
- Creating or removing a private network requires host-wide `manage`.
- A caller limited to some imps may add an image only under a name that its grant covers, from a ref
  that starts with its image prefix and is pinned by digest. It may pin a held image by the same
  name and prefix. A build, a template, an alias and a removal need `manage` on the host.
- A grant selects by name, project, label and owner. A list that is `null` matches everything, and
  names with no projects match only imps with no project.
- The project, labels, owner and name are judged as they are in the write's transaction. An imp that
  was relabelled during the wait passes when the caller may touch it now, and is refused when not.
- With `change`, the same single grant must reach the imp before and after, so nobody moves an imp
  out of or into their reach.
- An imp that the caller can't see answers `NOT_FOUND`, with the words for an imp that doesn't
  exist. One that the caller sees and may not change answers `FORBIDDEN` with the closest grant.
- For a [filtered lease list](../features/leases.md#the-calls), pass the imp to `decideImp` when
  found. For a missing name, pass `{ name, project, labels: {}, owner: null }` from the request. For
  a missing ID, use `name: ''` and `project: null`. Check `read` before `exec` on the same values.
  Neither check looks up the imp again.
- A removed credential answers `UNAUTHORIZED`, and an expired one `FORBIDDEN`.
- A caller with a list of secrets that it may give can't copy or move an imp. So a copy brings every
  grant that fits, or none.
- A stored grant that can't be read disables its token. It never falls back to a wider one.
- Work by impd itself passes `'impd'` as `by`. A request never does.

## Finding the caller

- A request with `inProcess` set is a call that impd makes for a caller, so that caller is the
  answer. Only the API server sets it.
- For any other, the order is bearer token, dashboard session, tailnet address. A bad bearer refuses
  the request, whatever else it carries.
- The root token has no row, so its rights are always live. Its name and ID, `root`, are reserved.
- A bound SSH key wins over the same key in the host's `authorized_keys` file, so binding narrows
  it. A key that the file lists can't be unbound, because it would then reach every imp.
- A tailnet rule and a line of `authorized_keys` are settings of the host, not credentials that impd
  stores. A change to one serves the next caller.
- A failed lookup of a tailnet address gives no identity.
- A way in is asked only for a request on a listener that it names. The public listener takes the
  tokens of OAuth clients and of service clients, and no credential that this service has itself.

## Ending what a credential opened

Removing a credential, or taking a right from it, commits first. Then the service aborts `ended` for
its ID. A client whose credential lost only a right connects again. For a removed one the service
keeps the ID until impd stops, so a connection that finishes opening a moment later ends at once.
Every feature that keeps something open passes `caller.ended` on: a command, a tunnel, SSH, an event
stream, an MCP call.

## Hard case: a token loses a secret while an imp moves

Token `ci` may give the secret `registry`. An operator takes it off the list. Every imp that `ci`
manages loses that grant in the same commit, whoever made the grant, also an imp that a move has
claimed.

```ts
const done = await deps.transact(async (trx) => {
  const refused = await checkHost(caller, 'manage')(trx); // first, always

  if (refused !== null) {
    return refused;
  }

  const next = await bindGrantable(trx, change); // each name with its generation now
  await tables.put(trx, 'tokens', next.row);

  const imps = await deps.imps.listImps('all', trx); // hidden ones too
  const reached = imps.filter((imp) => isManagedBy(next.row, imp)).map((imp) => imp.id);
  await deps.dropGrants(trx, reached, next.lost);

  return next;
});

if (!isRefused(done)) {
  replaceInMemory(done.row); // after the commit, so memory never holds what was rolled back
  await deps.applyGrants(); // ends what the old grants still serve
}
```

A claim doesn't stop this. `dropGrants` uses `revokeFor`, which takes a right away without the proof
that a new row needs. The other host drops what it already received when the move ends: see
[rights that go on the way](../core/the-imp.md#rights-that-go-on-the-way).

## What can arrive in the middle

| Event                                  | Before the write commits                  | After it                                                                              |
| -------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------- |
| the credential is removed or narrowed  | the check refuses, and nothing is written | the write stands, and `ended` aborts what is open                                     |
| the credential expires                 | refused, on the clock of the write        | the write stands; an event stream ends at the expiry                                  |
| the imp is relabelled or moves project | judged as it is now                       | nothing                                                                               |
| impd is killed                         | nothing is written                        | the maps are read again from the tables; an audit row that wasn't written yet is lost |
| the same request twice                 | each is checked by itself                 | a repeated create is checked on the imp that it answers with                          |

Stored work isn't checked again when it goes on after a restart: its caller was checked in the
commit that stored it.

## Today's behaviour

| Behaviour                                            | Here                                                   | Held by                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| a removed token can't finish a waiting call          | kept                                                   | `#withImp refuses a caller whose token was removed before its turn, and runs no action`                  |
| impd repairs a dead imp before it refuses the caller | kept                                                   | `#withImp completes impd's repair of a sleeping imp whose memory is lost, then refuses a removed caller` |
| a wrong bearer never falls through                   | kept                                                   | `#authenticate refuses a wrong bearer token, even with a valid session beside it`                        |
| a late connection of a revoked ID ends               | kept                                                   | `#revoke aborts every signal asked for after it, as for a socket that authenticated before`              |
| a lost secret leaves the token's imps only           | kept                                                   | `it revokes a secret taken off the list on the token’s imps only`                                        |
| an imp relabelled during a call                      | changed: judged again; a fork still answers `CONFLICT` | `#imps.update uses the placement after waiting when the caller’s project still matches`                  |

## What holds each boundary

| Boundary                                         | Held by                                                     | What that can't see                                            |
| ------------------------------------------------ | ----------------------------------------------------------- | -------------------------------------------------------------- |
| no change to an imp without a caller or `'impd'` | a type: `Ask.by` is required                                | `'impd'` in a request's path; lint refuses it in a routes file |
| one place decides                                | import lint: only this service imports `decide`             | a rule written again by hand                                   |
| each procedure has an access rule                | a test that reads the [API contract](../core/public-api.md) | whether the rule is the right one                              |
| no service imports another                       | import lint; the three functions arrive in `AccessDeps`     | a type from the shared file, which holds words and no code     |

## Builder decides

- the split into files, and how the maps in memory are keyed
- the words of each refusal, with the codes above kept
- how the audit finds the imp that a call names, as long as the API contract declares it

## Designer's calls

- A relabelled imp is judged again, so the caller's work isn't lost to a label that doesn't matter.
  Turned down: compare with the first look.
- Dashboard sessions, OAuth and service clients belong to
  [`features/sign-in`](../features/sign-in.md), which adds them with `addWayIn`. Turned down: this
  service owning every credential.
- impd can lose the audit rows of its last moments when it is killed. An operator sees the gap
  beside the log. Waiting for the row would slow every call.
- A service serves its own procedures, `tokens.*` and `audit.calls` here. Turned down: a feature
  that only forwards them.

## Remaining work

- Step 15.2 supplies `readSecretRef`, `dropGrants` and `applyGrants`. Until then the token store
  [deletes the grants itself](../../../services/daemon/src/platform/db/remove-token-grants.ts),
  without `revokeFor`.
- Step 17.19 adds the [OAuth way in](../features/sign-in.md) through `addWayIn`. Then each way in
  reads the `RequestFacts` and has its own `readLive`: `tokens.readLive` here for tokens and SSH
  keys, and sign-in's own for OAuth users. Now a way in reads the raw request, and
  [one function](../../../services/daemon/src/services/access/auth/require-live-credential.ts) reads
  the rows of every kind of credential.
- Give each operation that still takes a principal and a
  [`checkHeld`](../../../services/daemon/src/platform/db/read-imp-by-target.ts) a `Check` in their
  place, and give a create its `checkCreate`. Then images, checkpoints and the imps code stop
  importing this service's decision. For a route that isn't registered as a part,
  [`buildWriteTarget`](../../../services/daemon/src/services/access/build-write-target.ts) makes the
  `checkHeld`. Delete it with the last such route: 17.5 moves the checkpoint routes and 17.25 the
  routes of the imps API.
- Judge the source of a fork again after its capture. A source that was relabelled in between
  answers `CONFLICT`.
- Make `hostPart` for step 17.7. A restore now reads tokens from the copy of the database and puts
  them back with `createRestored` of the token store.
- Give the `Access` object the calls of the contract, as each feature moves from a principal to a
  `Caller` and a `Check`. Commands, SSH, tunnels and guest services still get single functions of
  this service from the composition root. The public MCP route still makes its own caller lookup,
  until step 17.19, and the peer routes of a move call
  [`checkAccess`](../../../services/daemon/src/services/access/check-access.ts), until moves own
  their ticket's rules.

## Integration dependencies

- Step 15.1 owns the request's `Check` or `HostCheck`, the decision on current placement and the
  rule that a route cannot act as `'impd'`. The
  [turn and write contracts](../core/holding-an-imp.md) carry the check in `Ask.by`. Each
  [life step](../plan.md) that replaces a legacy operation carries the same check into the new
  writer.
- Step 15.1 checks which imps a token may manage and removes lost grants in the token update's
  transaction. Step 15.2 owns the [grant table](./secrets-and-grants.md) and supplies the
  `revokeFor` adapter for claimed imps. Step 16.4 covers withdrawal on a receiving host. Step 17.6
  covers [copying grants with the fork](../features/forks.md) before it starts.
- Step 13.7 reads token hashes and rights from the current tables. Access owns that data and the
  [contract for its host part](../contract/services/access.ts). Step 17.7
  [assembles the services' host parts](../features/backups.md) and removes the readers from 13.7.

## Done when

A ticked line names the test that proves it. The others say what is missing. Each path starts in
`services/daemon/src/`, except those in `libs/` and `scripts/`.

- [x] A write whose token is removed while the call waits for the imp is refused:
      `it refuses a $route call whose token went while it waited on the imp’s lock` in
      `surface/create-imp-routes.test.ts`. The same holds while the imp starts:
      `it answers $code to a $call and sends nothing when its $loss during the wake` in
      `features/commands/create-file-api.test.ts` and `features/guest-services/service-api.test.ts`,
      and `it answers $code to a kill and ends nothing when its $loss during the wake` in
      `features/sessions/create-sessions.test.ts`
- [x] An imp is judged by the project it has after the wait:
      `#imps.update hides the state of a running imp that leaves the caller’s project while waiting`
      and
      `#imps.update goes on for an imp that moved to another project of the caller while waiting` in
      `surface/create-imp-routes.test.ts`
- [x] An imp out of sight is answered with the words for a missing one:
      `it fails %s on an imp no grant reaches with the error of a name that does not exist` in
      `services/access/require-call-access.test.ts`
- [x] No other way in is asked after a bad bearer: `it never tries a way in after a bearer refusal`
      in `services/access/read-caller.test.ts`
- [x] The public listener takes no token of this host:
      `it refuses /mcp with the root token, as it takes only an OAuth access token` and
      `it refuses /mcp with a named imp token` in `surface/oauth/public-listener.test.ts`
- [x] A connection that opens after its token went ends:
      `it closes at once a socket that opens after its token is revoked` in
      `surface/create-router.test.ts`
- [x] An event stream whose token loses a right ends:
      `it ends an event stream after a token loses $right and accepts the token again` in
      `features/events-and-operations/create-event-routes.test.ts`
- [x] An image under a covered name is refused when its ref has another prefix or no digest, for a
      new name and for one that is held: the rows of `#decide answers image with $title` in
      `services/access/principal/decide.test.ts`
- [x] Only the imps of the owners that a grant names are reached: the owner rows of
      `#isGrantMatching $title` in `libs/api/src/schemas/is-grant-matching.test.ts`
- [x] A caller limited to some imps gets an answer to a list:
      `it lists a token limited to dev-* only its imps` in `surface/create-router.test.ts`
- [ ] A lost secret is taken from an imp that a move has claimed:
      `it drops a withdrawn secret from an imp marked for a move` in
      `services/access/create-access-procedures.test.ts` covers the move mark of today. It needs the
      same test on a claim, once moves use claims in step 12.2 and step 15.2 supplies `revokeFor`
- [x] Every procedure of the contract has an access rule:
      `it finds an access rule on every procedure of the contract` in
      `libs/api/src/contract/collect-procedure-access.test.ts`
- [x] Lint refuses a planted import of `decide` from a feature, and a planted `'impd'` in a routes
      file: the `services/access/principal/decide.ts` rows of `it rejects an import from %s of %s`,
      and `it refuses impd itself as the caller of a write in $file`, both in
      `scripts/src/test-utils/read-import-zone-failures.test.ts`
