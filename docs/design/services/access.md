# Who is calling, and may they do this

Every way into impd finds one caller, one pure function decides what that caller may do, and the
same decision runs again in the transaction that writes. So a token that is removed while its call
waits for an imp changes nothing. The service hands its decision to the core as a `Check`, and no
other part learns the access rules.

It has more than two users: the imps API, commands, SSH, tunnels, leases, moves and the MCP server
all check a caller here.

## A call, checked twice

```ts
// in a feature that stops an imp for a caller
async function stopImp(needs: StopNeeds, request: RequestFacts, ref: ImpRef) {
  const caller = await needs.access.findCaller(request);

  if (isRefused(caller)) {
    return caller;
  }

  const seen = await needs.imps.readImp(ref);

  // answers at once, before anything waits
  const refused = needs.access.decideImp(caller, seen, { scope: 'exec' });

  if (refused !== null || seen === null) {
    return refused;
  }

  // the same decision again, on the caller and the imp as they are after the wait
  const by = needs.access.checkImp(caller, { scope: 'exec' });

  return needs.imps.withImp({ id: seen.id, by, signal: caller.ended }, (held) =>
    held.stop({ how: 'asked', why: 'api', isGraceful: true }),
  );
}
```

The first look gives a fast answer and picks the imp by ID. The second one counts. The
[holds page](../core/holding-an-imp.md) says when the core runs a `Check`.

## The contract

```ts
// services/access

// A caller is an issuer and a subject. A name is only for messages.
export interface Principal {
  readonly id: { readonly iss: string; readonly sub: string };
  readonly kind: 'token' | 'dashboard' | 'ssh' | 'tailnet' | 'oauth' | 'service' | 'host' | 'imp';
  readonly display: string;
  readonly grants: readonly AccessGrant[];
  readonly grantable: readonly SecretRef[]; // secrets it may give to imps
  readonly credentialID: string;
  readonly canOwn: boolean; // false for one that has no stable ID, such as the root token
  readonly endedBy: readonly string[]; // each ID whose removal ends this caller
  readonly expiresAtMs: number | null;
  // …existing fields
}

export interface Caller {
  readonly principal: Principal;
  // aborts when a credential in endedBy is removed, also for a call that was still opening
  readonly ended: Stop;
}

// What a way in may read of a request. The API server fills it, and a client can set none of it.
export interface RequestFacts {
  readonly listener: 'api' | 'public'; // the one that the request came in on
  readonly bearer: string | null;
  readonly sessionCookies: readonly string[]; // each one of that name: a browser may send two
  readonly takesCookies: boolean; // false for a path that no browser page calls
  readonly isSameOrigin: boolean;
  readonly peerAddress: string;
}

// One kind of credential. This service has tokens, SSH keys and tailnet identities. The feature that
// owns another kind adds it.
export interface WayIn {
  readonly kinds: readonly Principal['kind'][];
  readonly on: readonly RequestFacts['listener'][]; // the listeners where it counts
  // null: the request tries no credential of this kind, so the next way in is asked.
  // Refused: it tried one and failed. Nobody else is asked.
  readonly findPrincipal: (request: RequestFacts) => Promise<Principal | Refused | null>;
  // the principal with the rights that its rows hold in this transaction
  readonly readLive: (trx: Trx, principal: Principal) => Promise<Principal | Refused>;
}

export interface ImpNeed {
  readonly scope: 'read' | 'exec' | 'manage';
  // the imp after the change: one grant must cover it before and after
  readonly change?: Pick<ImpChange, 'name' | 'project' | 'labels'>;
  // the call copies the imp or sends it away
  readonly isCopied?: true;
}

export interface Access {
  readonly findCaller: (request: RequestFacts) => Promise<Caller | Refused>;
  readonly findKeyCaller: (publicKey: string) => Promise<Caller | Refused>;
  // on the values it is given, with no read
  readonly decideImp: (caller: Caller, imp: Imp | null, need: ImpNeed) => Refused | null;
  // the same decision for the write, on the caller's rows and the imp of that transaction
  readonly checkImp: (caller: Caller, need: ImpNeed) => Check;
  readonly checkCreate: (caller: Caller) => Check;
  readonly checkGrant: (caller: Caller, secret: SecretRef) => Check;
  readonly checkHost: (
    caller: Caller,
    scope: 'read' | 'manage',
  ) => (trx: Trx) => Promise<Refused | null>;
  // which secrets a copy that this caller makes may bring
  readonly readGrantable: (trx: Trx, caller: Caller) => Promise<(secret: SecretRef) => boolean>;
  // the same for an image, by the prefix that a token may write
  readonly checkImage: (caller: Caller, scope: 'read' | 'manage') => ImageCheck;
  // for lists, events and errors that name other imps
  readonly canSee: (caller: Caller, imp: Imp) => boolean;
  // for a row that outlived its imp, such as a checkpoint: judged by the imp's last definition
  readonly canSeeRow: (caller: Caller, was: Pick<Imp, 'name' | 'project' | 'labels'>) => boolean;
  // whether a caller could reach an imp of this name, before anybody reads whether there is one
  readonly couldReach: (
    caller: Caller,
    name: { readonly project: string | null; readonly name: string },
  ) => boolean;
  // for the features that own other credentials; throws once core.start has begun
  readonly addWayIn: (way: WayIn) => void;
  // for sign-in, which turns a token into a browser session
  readonly tokens: {
    readonly findBySecret: (secret: string) => Principal | null; // from memory
    readonly findByID: (id: string) => Principal | null;
    readonly readLive: (trx: Trx, id: string) => Promise<Principal | Refused>;
  };
  // for the feature that owns another kind of credential, after it removed one
  readonly endCredential: (id: string) => void;
  // never awaited and never fails the call
  readonly recordCall: (call: ApiCall) => void;
}

export interface AccessNeeds {
  readonly imps: Pick<Imps, 'listImps'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly issuer: string; // this host, from host-identity
  readonly nowMs: () => number;
  // three functions of secrets-and-grants, joined in the feature list
  readonly readSecretRef: (trx: Trx, name: string) => Promise<SecretRef | null>;
  readonly dropGrants: (
    trx: Trx,
    imps: readonly ImpID[],
    secrets: readonly string[],
  ) => Promise<void>;
  readonly applyGrants: () => Promise<void>;
}
```

`dropGrants` and its two neighbours are the only way this service reaches a grant. It also keeps the
calls behind `tokens.*` and `audit.calls`: create, list, update and remove a token, bind and unbind
a key, and bring tokens back from a backup.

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
- The decision covers a host, an imp, a new imp, an image and a grant of a secret. A move's ticket
  has rules of its own, which [`features/moves`](../features/moves.md) keeps.
- The project, labels, owner and name are judged as they are in the write's transaction. An imp that
  was relabelled during the wait passes when the caller may touch it now, and is refused when not.
- With `change`, the same single grant must reach the imp before and after, so nobody moves an imp
  out of or into their reach.
- An imp that the caller can't see answers `NOT_FOUND`, with the words for an imp that doesn't
  exist. One that it sees and may not change answers `FORBIDDEN` with the closest grant.
- A removed credential answers `UNAUTHORIZED`, and an expired one `FORBIDDEN`.
- A caller with secrets that it may give can't copy or move an imp.
- A stored grant that can't be read disables its token. It never falls back to a wider one.
- Work by impd itself passes `'impd'` as `by`. A request never does.

## Finding the caller

- The order is bearer token, dashboard session, tailnet address. A bad bearer refuses the request,
  whatever else it carries.
- The root token has no row, so its rights are always live. Its name and ID, `root`, are reserved.
- A bound SSH key wins over the same key in the host's `authorized_keys` file, so binding narrows
  it. A key that the file lists can't be unbound, because it would then reach every imp.
- A tailnet rule and a line of `authorized_keys` are settings of the host, not credentials that impd
  stores. A change to one serves the next caller.
- A failed lookup of a tailnet address gives no identity.
- A way in is asked only for a request on a listener that it names. The public listener takes the
  tokens of OAuth clients and no other credential.

## Ending what a credential opened

Removing a credential commits first. Then the service aborts `ended` for its ID, and keeps the ID
until impd stops, so a connection that finishes opening a moment later ends at once. Every feature
that keeps something open passes `caller.ended` on: a command, a tunnel, SSH, an event stream, an
MCP call.

## Hard case: a token loses a secret while an imp moves

Token `ci` may give the secret `registry`. An operator takes it off the list. Every imp that `ci`
manages loses that grant in the same commit, whoever made the grant, also an imp that a move has
claimed.

```ts
const done = await needs.transact(async (trx) => {
  const refused = await checkHost(caller, 'manage')(trx); // first, always

  if (refused !== null) {
    return refused;
  }

  const next = await bindGrantable(trx, change); // each name with its generation now
  await tables.put(trx, 'tokens', next.row);

  const imps = await needs.imps.listImps('all', trx); // hidden ones too
  const reached = imps.filter((imp) => isManagedBy(next.row, imp)).map((imp) => imp.id);
  await needs.dropGrants(trx, reached, next.lost);

  return next;
});

if (!isRefused(done)) {
  replaceInMemory(done.row); // after the commit, so memory never holds what was rolled back
  await needs.applyGrants(); // ends what the old grants still serve
}
```

A claim doesn't stop this. `dropGrants` uses `revokeFor`, which takes a right away without the proof
that a new row needs. The other host drops what it already received when the move ends: see
[rights that go on the way](../core/the-imp.md#rights-that-go-on-the-way).

## What can arrive in the middle

| Event                                  | Before the write commits                  | After it                                                                              |
| -------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------- |
| the credential is removed              | the check refuses, and nothing is written | the write stands, and `ended` aborts what is open                                     |
| the credential expires                 | refused, on the clock of the write        | the write stands; an event stream ends at the expiry                                  |
| the imp is relabelled or moves project | judged as it is now                       | nothing                                                                               |
| impd is killed                         | nothing is written                        | the maps are read again from the tables; an audit row that wasn't written yet is lost |
| the same request twice                 | each is checked by itself                 | a repeated create is checked on the imp that it answers with                          |

Stored work isn't checked again when it goes on after a restart: its caller was checked in the
commit that stored it.

## Today's behaviour

| Behaviour                                            | Here                                                              | Held by                                                                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| a removed token can't finish a waiting call          | kept                                                              | `#withImp refuses a caller whose token was removed before it held the lock, and runs no action`          |
| impd repairs a dead imp before it refuses the caller | kept                                                              | `#withImp completes impd's repair of a sleeping imp whose memory is lost, then refuses a removed caller` |
| a wrong bearer never falls through                   | kept                                                              | `#authenticate refuses a wrong bearer token, even with a valid session beside it`                        |
| a late connection of a revoked ID ends               | kept                                                              | `#revoke aborts every signal asked for after it, as for a socket that authenticated before`              |
| a lost secret leaves the token's imps only           | kept                                                              | `it revokes a secret taken off the list on the token’s imps only`                                        |
| an imp relabelled during a call                      | changed: judged again, where the call was refused with `CONFLICT` | the builder writes one                                                                                   |

## What holds each boundary

| Boundary                                         | Held by                                                     | What that can't see                                            |
| ------------------------------------------------ | ----------------------------------------------------------- | -------------------------------------------------------------- |
| no change to an imp without a caller or `'impd'` | a type: `Ask.by` is required                                | `'impd'` in a request's path; lint refuses it in a routes file |
| one place decides                                | import lint: only this service imports `decide`             | a rule written again by hand                                   |
| each procedure has an access rule                | a test that reads the [API contract](../core/public-api.md) | whether the rule is the right one                              |
| no service imports another                       | import lint; the three functions arrive in `AccessNeeds`    | nothing known                                                  |

## Builder decides

- the split into files, and how the maps in memory are keyed
- the words of each refusal, with the codes above kept
- how the audit finds the imp that a call names, as long as the API contract declares it

## Designer's calls

- A relabelled imp is judged again and not refused. The rights decide, and the caller's work isn't
  lost to a label that doesn't matter. Turned down: compare with the first look.
- Dashboard sessions, OAuth and service clients belong to
  [`features/sign-in`](../features/sign-in.md), which adds them with `addWayIn`. Turned down: this
  service owning every credential.
- impd can lose the audit rows of its last moments when it is killed. An operator sees the gap
  beside the log. Waiting for the row would slow every call.
- A service serves its own procedures, `tokens.*` and `audit.calls` here. Turned down: a feature
  that only forwards them.

## Build steps

1. Move the principal, the decision, the token store and the audit into `services/access`, changing
   nothing.
2. Open the three tables through `openTables`, and take the other ways in through `addWayIn`.
3. Build a `Check` in place of the caller and the approved placement, one procedure at a time.
4. Delete the placement comparison when no caller is left.

## Done when

- [ ] `it refuses a write whose token is removed while the call waits for the imp`
- [ ] `it judges an imp by the project it has after the wait`
- [ ] `it answers an imp out of sight with the words for a missing one`
- [ ] `it asks no other way in after a bad bearer`
- [ ] `it takes no token of this host on the public listener`
- [ ] `it ends a connection that opens after its token went`
- [ ] `it takes a lost secret from an imp that a move has claimed`
- [ ] `it finds an access rule for every procedure of the contract`
- [ ] lint refuses a planted import of `decide` from a feature, and a planted `'impd'` in a routes
      file
