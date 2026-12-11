# Identity, names and authorization

- **Status:** draft

Read this before you build or change impd's identity, names or authorization. Every procedure takes
an imp by ID or by name, and names can sit in a project. Every caller becomes one `Principal`, an
issuer and a subject with a list of access grants, and one pure function, `decide()`, answers every
call. The `imp` principal kind and the `self` grant are ready for an imp to become a caller, but no
authenticator issues one yet. The broker and the resolver learn which imp a guest connection came
from through its slot lease. Hosts trust each other through pinned keys, and a fleet controller
later becomes one more trusted issuer.

## Shape

```mermaid
flowchart LR
  req[API call, ssh, MCP, move peer] --> auth[Authenticators]
  auth --> p[Principal]
  p --> d["decide()"]
  imp[imp row: owner, project, labels] --> d
  guest[guest connection] --> attr[GuestAttribution]
  attr --> lease[SlotLease]
  peer[peer host] -->|RFC 9421 signature| trust[TrustBundle]
  trust --> auth
```

## Contracts

### Imp references

```ts
await impz.imps.wake({ name: 'shop/pr-142' }); // or a plain name, or the imp's ID
// → the imp with project 'shop' and name 'pr-142', served at pr-142--shop.<domain>
```

```ts
// @impz/api. One validated string on the wire, so the JSON Schemas stay a string.
const ImpRefSchema = z.string().refine(isImpRef, 'an imp ID, a name, or project/name');

type ImpRef =
  | { readonly kind: 'id'; readonly id: string } // matches the UUID pattern
  | { readonly kind: 'name'; readonly project: string | null; readonly name: string };

// The field keeps the name `name` until the next major version, which renames it `imp`.
const ImpRefInputSchema = z.object({ name: ImpRefSchema });
```

- Each `name` input that names an existing imp takes an `ImpRef`, as do a fork's `source` and an
  image's `imp`. The wire field stays `name`. `imps.create`'s `name` and a fork's `name` are new
  names, as are `moves.receive`'s and `backups.restore`'s `as`.
- The exec and tunnel socket messages and the SSH login username take a reference too, and resolve
  it the way a route does. An exec ticket holds the resolved imp's ID and compares by ID, so a
  ticket issued for one spelling works for another spelling of the same imp.
- `imps.destroy`'s `id` is an imp ID. It must name the imp the reference resolves to, or the call
  fails with `CONFLICT` and the reason `id_changed`: the name passed to another imp after the caller
  read it, which the caller couldn't prevent.
- A plain name means the imp with no project. It never falls back to an imp in a project.
- A reference to an imp that doesn't exist, or that the caller may not see, fails with the same
  `not_found`. A `names` or `projects` selector decides a reference to no imp as it would an imp
  with that project and name, so the two cases give a caller the same answer. A handler acts on the
  imp the check resolved, by its ID, and a lock never takes a reference's text as its key, so two
  spellings of one imp share one lock.

### Projects and labels

- An imp's host label is `<name>` with no project and `<name>--<project>` in one. impd serves the
  imp at `<label>.<domain>`, one label under the existing wildcard certificate, and a private
  network's DNS serves each member at the same label. The guest's hostname stays the bare name.
- A project name is 3 to 30 characters of `a-z`, `0-9` and `-`, with no leading, trailing or doubled
  `-`. An imp in a project needs a name of 3 or more characters with no `--`. A label is at most 63
  characters: a name of up to 31, `--`, and a project of up to 30.
- Two imps can share a label. A name with no project may hold `--` (`NameSchema` allows it), so
  `pr--shop` with no project and `pr` in `shop` share a label. impd refuses every write that gives
  an imp a label another imp holds, with `CONFLICT`: a create, a fork, a restore, a move and a
  template build. A move header and a backup manifest also have to hold a valid project, and a name
  that fits a project, or impd refuses them before it writes anything. An older header or manifest
  with no `project` reads as no project.
- impd never parses a label into a name and a project. It finds the imp whose label, computed from
  its name and project, equals the one in the request, and acts on that imp by ID. A host that holds
  two imps with one label, from before impd refused it, serves neither at that label, and logs both
  at start.
- A tailnet service is named by the prefix and the label. When that is longer than the 63 characters
  a tailnet allows, or when it ends in a hyphen, the imp gets no tailnet service, `imps.url` returns
  no `service` for it, and impd logs why.
- An imp has at most 32 labels. Keys and values are 1 to 63 characters of `a-z`, `0-9`, `-`, `_` and
  `.`.
- The imps table gains `owner_iss`, `owner_sub`, `project` and `labels`. Names are unique per
  project, with no project counted as one project.
- `imps.create` and a fork take `project` and `labels`. A fork's default is its source's project and
  labels, and its owner is the caller. No procedure changes an owner.
- `imps.update` takes `project` and `labels`. `labels` replaces the whole set, and an update that
  leaves `labels` out keeps the set. `project: null` takes the imp out of its project, and an update
  that leaves `project` out keeps it. A fork that names `project: null` is made in no project, and
  the check decides on that fork, not on the source's project.
- A call that breaks one of these rules changes nothing: a name that does not fit a project (under 3
  characters, or holding `--`) on a create, a fork or an update, a name that is taken in the new
  project, and a host label that another imp holds. An update checks the label in the transaction
  that writes it, as an insert does.
- A changed project changes the imp's host label, and with it the name of its tailnet service. Its
  URLs, public record and private network names follow at once. From the update's commit, a new
  request through the old tailnet name reaches no imp: while the old name's socket is open, its
  listener answers 404, because it checks the imp's current service name on each request. The
  update's change event then makes impd close that socket, which ends any connection still open
  through it, and run a names pass, which removes the old service and publishes the new one.
- The guest hostname stays the bare name. The update returns once impd has tried to write the public
  record of the new label, with a warning when the record is not written yet. The same change event
  restarts the slot's listener in the wake proxy under the new host label, and the listener serves
  only the imp that held the slot when it started. The egress table, which holds the private network
  names, rebuilds from the database.
- A tagged tailnet node with no stable ID owns nothing, because a later node can take its name, so
  the imps it creates have no owner. An imp that a tagged node created before nodes had their own
  `tailnet-node:` form keeps the `tailnet:<stable node ID>` owner it was stored with.
- An imp that arrives by a move keeps its owner, project and labels. A restore keeps the stored
  ones.

### Principals and grants

```ts
const token = await impz.tokens.create({ grants: [{ scope: 'exec', on: { projects: ['shop'] } }] });

decide({ principal, scope: 'exec', target: { on: 'imps', imps: [shopPr142], becomes: null }, now });
// → { allowed: true, by: { scope: 'exec', on: { projects: ['shop'] } } }
```

```ts
// @impz/api
type Scope = 'read' | 'exec' | 'manage'; // ranked: a grant of one scope allows every lower one

interface PrincipalId {
  readonly iss: string; // `host:<hostId>` for this impd; a controller's URL later
  // `token:<id>` (`token:root` for the root token), `ssh:<fingerprint>`, `tailnet:<login>` for a
  // tailnet user, `tailnet-node:<stable node ID>` for a tagged node, `grant:<id>`,
  // `service:<name>`, `imp:<id>`
  readonly sub: string;
}

// Every listed dimension must match; an absent one matches all, except that `names` with no
// `projects` matches only imps with no project.
interface Selector {
  readonly projects?: readonly (string | '-')[]; // '-' is no project
  readonly owners?: readonly PrincipalId[];
  readonly labels?: Readonly<Record<string, string>>; // each pair must be on the imp
  readonly names?: readonly string[]; // name globs; see "Callers from before grants"
}

// Named apart from the secret-grant `Grant` that @impz/api already exports.
interface AccessGrant {
  readonly scope: Scope;
  readonly on: 'all' | 'self' | Selector; // 'self' reaches only the principal's own imp
}
```

```ts
// platform/principal, below every layer that calls it, so a write in platform/db can call decide().
// Pure and synchronous: every fact it needs is in the request.
interface AccessRequest {
  readonly principal: Principal;
  readonly scope: Scope;
  readonly target: Target;
  readonly now: number; // epoch ms; decide() refuses a principal past expiresAt
}

interface Principal {
  readonly id: PrincipalId;
  readonly kind: 'token' | 'dashboard' | 'ssh' | 'tailnet' | 'oauth' | 'service' | 'host' | 'imp';
  readonly display: string; // for messages and the audit log
  readonly grants: readonly AccessGrant[];
  readonly grantable: readonly GrantableSecret[]; // as today; empty for oauth and service
  readonly imageRefPrefix: string | null; // as today
  readonly credentialId: string; // the ID that proved the identity, for the audit log
  readonly revokedBy: readonly string[]; // every token, grant or SSH key ID whose removal ends it
  readonly expiresAt: number | null;
  readonly impId: string | null; // set for an `imp` principal; `self` reads it
}

interface ImpAttributes {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly owner: PrincipalId | null; // null for an imp created before owners, or by a tagged node with no stable ID
  readonly labels: Readonly<Record<string, string>>;
}

type Target =
  | { readonly on: 'any' } // a call that touches no imp, such as whoami
  | { readonly on: 'host' } // host settings, tokens, system info, a host-wide exec
  // An existing imp. `becomes` is the imp after an imps.update, and null for any other call.
  | {
      readonly on: 'imps';
      readonly imps: readonly ImpAttributes[];
      readonly becomes: ImpAttributes | null;
      // marks a fork's source and a move's imp, which a caller that may grant secrets never touches
      readonly forksOrMoves?: true;
    }
  // A new imp, from create or fork. Its owner is the caller.
  | { readonly on: 'create'; readonly creates: Omit<ImpAttributes, 'id' | 'owner'> }
  // An image call. `name` is the image's name; `sourceImp` is the imp an image is made from, if any.
  // `held` marks a call on an image the host already holds, such as a pin, and then `ref` is the
  // held image's ref, or null when none is held.
  | {
      readonly on: 'image';
      readonly name: string;
      readonly ref: string | null;
      readonly sourceImp: ImpAttributes | null;
      readonly held: boolean;
    }
  // `secret.generation` is the secret's current generation, or null when no such secret exists.
  | {
      readonly on: 'grant';
      readonly imps: readonly ImpAttributes[];
      readonly secret: { readonly name: string; readonly generation: string | null };
    }
  // A peer's move call. `isAllowedNow` comes from the move's own phase table, and `survivesExpiry`
  // is true for the calls that run on an expired ticket. The receiver's ticket passes an `abort`,
  // and a `commit` that already took effect. The sender's ticket passes `ask` and `done`.
  | {
      readonly on: 'move';
      readonly peer: PrincipalId;
      readonly ticketPeer: PrincipalId;
      readonly expiresAt: number;
      readonly isAllowedNow: boolean;
      readonly survivesExpiry: boolean;
    };

type Decision =
  | { readonly allowed: true; readonly by: AccessGrant | null } // null for a `move` target
  | {
      readonly allowed: false;
      readonly message: string;
      readonly reason: ForbiddenReason | null;
      readonly closest: AccessGrant | null;
    };

declare function decide(request: AccessRequest): Decision;
```

### How `decide()` answers

- A grant matches an imp when its scope ranks at or above the request's, and its `on` matches that
  imp. A request whose target names imps is allowed when each of them has a matching grant, and `by`
  is the grant that matched the first imp. A request whose target names no imp, such as `host`,
  `any`, `create` or an `image` with no `sourceImp`, is allowed when one grant at or above the
  request's scope matches the target itself, and `by` is that grant.
- `'all'` matches every imp, image and grant target. A `host` target matches only `'all'`. An `any`
  target matches any grant at or above the request's scope. `decide()` ignores grants for a `move`
  target and runs the checks below.
- For `imps` with `becomes`, a grant must match both the imp and what it becomes, so a caller can't
  relabel an imp out of reach of its own grants or into another's. An `imps.update` that changes the
  project or the labels passes `becomes`, built by the same function that the handler uses for the
  write. The handler also writes only to an imp whose project and labels still match the imp the
  check read, and an update or a fork that finds them changed fails with a conflict and writes
  nothing, so the check and the write can't differ.
- A fork checks its source as an `imps` target and its new imp as a `create` target, both at the
  procedure's scope. A `create` target is matched by its project, labels and new name.
- An `image` target is matched by a grant whose `names` or `'all'` covers the image's name, as
  patterns do today. The `imageRefPrefix` rule applies as today, so a caller with no `'all'` grant
  may add an image only from a ref, and its target never sets `sourceImp`. When `sourceImp` is set,
  the caller needs a grant that covers that imp too.
- A `move` target is allowed only when the peer is the ticket's peer, `isAllowedNow` is true, and
  the ticket hasn't expired or the call is one that outlives its ticket: the receiver's `abort`, a
  `commit` that already took effect, and the sender's `ask` and `done`. See
  [Moves](./moves.md#phases) for the calls each phase allows.
- `decide()` also runs the `grantable` check, the rule that `oauth` and `service` callers may not
  grant secrets, and the rule that a caller with `grantable` may not fork or move, which covers a
  `move` target too. Each keeps its `ForbiddenReason` value.
- A refusal's `closest` is the grant that matched the most target imps; among those, the one with
  the highest scope.
- The refusal of builder imps stays a separate check after `decide()`, because it reads the imp's
  kind.

### Where callers check

- The implementer middleware resolves every imp reference in the input, builds the `Target`, calls
  `decide()`, and hands the resolved imp records to the handler, keyed by the input's field name. A
  handler never resolves a reference again. The audit row takes the imp's ID, project and name as
  the middleware resolved them before the handler ran, so a destroy still records them, and the
  audit reads no imp after the call. A reference to no imp records the project and name it spells,
  with no ID. A create or a fork records its new name in the project its input names, in the
  source's project for a fork that names none, and takes the new imp's ID and project only from the
  handler's result.
- Every handler that writes re-reads the principal's credential where it writes, and fails when the
  credential was removed or has expired. A credential is live when its row exists:
  - a `token` or `dashboard` caller needs its row in `tokens`;
  - an `ssh` caller using a token's key needs the key's row in `token_ssh_keys` and its token's row
    in `tokens`;
  - an `oauth` caller needs the grant's `user` row, and its approving token's row when it has one.

  The root token, a tailnet caller, a service client and an `authorized_keys` key have no row to
  remove, so they stay live. Every kind fails once its `expiresAt` has passed, by the clock read at
  the check, not the one the middleware read. A removed credential fails with `UNAUTHORIZED` and an
  expired one with `FORBIDDEN`, and the audit row holds that code. A call runs the check at one of
  two places:
  - A write that is one transaction runs the check as the first statement of that transaction. The
    function that opens the transaction runs it, the `platform/db` write or the store method, and
    takes the caller or the caller's check as an argument. Removing a token is a transaction on the
    same single connection, so the write commits only when the credential was live in its
    transaction. A create runs the check in the transaction that writes the imp's row, its holds and
    the image's use, and decides the create again there, and a fork also the fork of its source, on
    the principal as its token's row holds it, so grants narrowed since the access check refuse the
    write.
  - Every other call runs the check after its last wait that can be long, such as the imp's lock, a
    mutex, the storage gate, the backup lock or the wait for a builder, and right before the first
    effect the caller asked for. Under the imp's lock, the lock re-reads the imp, probes its VM and
    makes any repair the probe calls for, then runs the check, then the action. A repair is impd's
    own fix of a dead VM's row, so it runs whole whatever the credential. A call on an imp named by
    the access check also fails with `CONFLICT` when the imp holds another project or labels once
    the lock is held. A storage collection runs the check inside the backend's sweep, after the
    sweep lists what it drops and before its first removal. An OAuth client update or delete runs it
    right before the call into the OAuth library, which reads the client again before its own write,
    out of impd's reach.

  A check holds only at its point. A call that passed its check runs to its end, and removing the
  token later neither stops nor undoes it: an image add that passed its check before the pull still
  writes the image. Nothing impd writes for the caller commits before the check, bookkeeping
  included, so a refused create or fork leaves the image's last use as it was, and a stream records
  the imp's activity only after the check. Two calls check more than once: an exec that needs the
  broker takes the imp's lock a second time after a wake, and a log follow checks each time it opens
  its streams again. A call from impd itself, such as the idle loop, names no caller and skips the
  check. `exec.ticket` audits only its refusals, so a ticket refused for a removed credential leaves
  an audit row.

  A write that changes grants or secrets also builds the principal again from the rows the check
  read and runs `decide()` again on the same target in that transaction, as `create-checked-grant`
  does, including a token with `manage` on every imp: its row is read in the same transaction, and
  the `grantable` list is the only part that skipped. A secret's replacement runs the check and the
  second `decide()` inside the upsert transaction. `tokens.create` runs its cover rule in its write
  transaction, after the check. `imps.update` takes the imp's lock and runs the check once the lock
  is held. It then runs `decide()` again on the principal the check read, against the target the
  access check used, `becomes` included, before it writes the project and labels. A create or a fork
  writes its project and labels in the transaction that runs its check.

- Exec tickets, lease routes, event, network and secret lists, and `imps.list` filter with
  `decide({ principal, scope: 'read', target: { on: 'imps', imps: [imp], becomes: null }, now })`.
  An event stream checks each event against the imp's attributes, which it reads from the imp change
  log.
- `imps.expose`, `imps.unexpose`, `networks.join` and `networks.leave` take `imps` targets at
  `manage`.
- MCP filters its tools by the highest scope among the principal's grants. The CLI's placement check
  calls `isGrantMatching`, which `@impz/api` exports beside `AccessGrant`.
- Priority admissions keep their name globs, because they are configuration and grant no access.

### Minting grants

- A caller mints a grant only when one of its own grants covers it. Grant A covers grant B when A's
  scope ranks at or above B's, and A's `on` is `'all'`, or every dimension A lists, B lists with a
  subset of A's values. For `names`, B's globs must each appear, as written, among A's globs. When A
  lists `names` and no `projects`, B may list no `projects` other than `'-'`, so a minted grant
  never reaches an imp in a project.
- Only an `imp` principal holds a `self` grant.
- `tokens.create` takes `grants` (1 to 32), or the old `scope` and `imps`, never both. It refuses a
  `self` grant with `BAD_REQUEST`, and a grant that none of the caller's grants covers with
  `FORBIDDEN`; for the old form it checks the one grant that `scope` and `imps` make. A selector in
  a new token's grants lists at most 32 entries per dimension; a stored grant or an identity may
  list more.
- A token stores its grants in the nullable `tokens.grants` column, as JSON. A row with NULL is a
  token from before grants, and its grants come from `scope` and `imps`. A row whose grants do not
  parse disables its token, which impd logs and leaves out of every read.
- A token made with `grants` still fills `scope` and `imps` on its row, as the highest scope and the
  name globs, or null when a grant is on `'all'`. A token whose grants name no globs, such as one
  limited to a project, reports an empty `imps`, never null, because a client from before grants
  reads null as every imp. A client from before grants reads them as a summary, and nothing decides
  access from them once `grants` is set. `tokens.list` and whoami return `grants`, and the old
  fields too until the next major version. A token from before grants has no `grants` in
  `tokens.list`.
- `grantable` and `imageRefPrefix` keep their rule in grant terms: the token needs a `manage` grant
  and no grant on `'all'`.
- The tokens routes stay `manageHost`, which only a `manage` grant on `'all'` passes. A token with
  `manage` on a project cannot manage tokens. `host` stays all-access only.
- `impz token new --grant <scope>:<selector>` makes a grant, and `impz token ls` and
  `impz token whoami` print each grant in the same spelling. The impd feature `tokenGrants` tells a
  client that impd takes `grants`.

### Callers from before grants

- Every caller made before grants keeps its scope and `imps` patterns as one grant: `'all'` for no
  patterns, and a `names` selector otherwise. These callers are tokens, tailnet rules, OAuth and MCP
  grants, SSH keys, the dashboard and service callers.
- A `names` selector with no `projects` matches only imps with no project, so such a caller can't
  move an imp into a project, and loses sight of an imp that someone else moves into one. A project
  is a boundary these callers never had.
- An imp with no owner, such as one created before owners, never matches an `owners` selector.
  `'all'`, project and name grants do.
- The audit log records an imp's ID and its `project/name`.
- `decide()` and `Principal` replace `access-policy.ts`, `check-grantable.ts`, the image checks in
  `check-image-*.ts`, and the `Caller` type.

### Authenticators

```ts
// identity/auth. authenticate() runs these in order and takes the first answer that isn't 'absent'.
interface Authenticator {
  readonly name: string;
  readonly authenticate: (
    request: Request,
  ) => Promise<
    | { readonly kind: 'absent' }
    | { readonly kind: 'refused'; readonly message: string }
    | { readonly kind: 'principal'; readonly principal: Principal }
  >;
}
```

The chain holds bearer tokens, the dashboard session, tailnet identity, OAuth and service clients on
the public MCP route. Signed host requests join the chain when impd verifies them. An OAuth grant
that an imp token approved ends when either one goes, so `revokedBy` lists both IDs, while
`credentialId` names the grant. A token-bound SSH key's `credentialId` is the key's own ID. Imp
workload tokens are out of scope.

SSH keys arrive in the SSH handshake, not in a `Request`, so the SSH login turns a key into a
principal through the token store, outside the chain. A lease's holder is the principal ID's `sub`.
The lease row stores the matching string from before principal IDs, such as
`tailnet:<stable node ID>`, so an older impd that a move lands the imp on still matches the holder.

### Guest attribution

```ts
const lease = attribution.attributeConnection(socket); // SlotLease | null
const lease = attribution.attributeDatagram(source); // SlotLease | null
```

```ts
// host-net. Reads leases from GuestNetwork and never writes them.
interface GuestAttribution {
  readonly attributeConnection: (socket: Socket) => SlotLease | null;
  readonly attributeDatagram: (source: DatagramSource) => SlotLease | null; // address and port, or a PROXY v2 header
}
```

- On Linux, the source address is the slot's outside address. The namespace drops a frame whose
  source isn't the guest's own address, and the host drops a packet from a veth whose source isn't
  that slot's outside address. The [guest network's drains](./guest-network.md#leases) make sure no
  input of a released lease reaches the slot's next lease.
- On macOS, every flow arrives from `imp-net`. The broker and the resolver accept a connection only
  when its peer's audit token is `imp-net`'s, and read the slot and the `leaseId` from its PROXY v2
  header. A header whose `leaseId` isn't an open lease is refused before a byte of guest data is
  read.
- Attribution returns only `open` leases. The caller drops input from any other.
- The broker and the resolver key every piece of per-guest state by `leaseId`, and the broker reads
  the lease again after the CONNECT head.

### Host trust

```ts
await impz.hosts.trust({ name: 'cobalt', key: peerJwk, url: 'http://100.64.0.7:7070' }); // run on each host
await impz.moves.send({ name: 'shop/pr-142', to: 'cobalt' });
```

```ts
// identity/trust
interface TrustBundle {
  readonly self: HostKeyIdentity; // the host's issuer and its Ed25519 key, from the state directory
  readonly findIssuer: (issuer: string) => TrustedIssuer | null;
  readonly addIssuer: (issuer: TrustedIssuer) => Promise<void>;
  readonly removeIssuer: (issuer: string) => Promise<void>; // also ends that issuer's sessions
}

interface TrustedIssuer {
  readonly issuer: string; // `host:<hostId>`, or a controller's URL later
  readonly kind: 'host' | 'controller';
  readonly keys: readonly JsonWebKey[]; // more than one during a key rotation
}
```

- impd signs every request to a peer with HTTP Message Signatures (RFC 9421). The signature covers
  the method, the target URI, `Content-Digest` of the body, the `Imp-Move-Ticket` header, a
  `created` time and a nonce.
- The receiver hashes the body as it reads it, and commits nothing whose hash differs from
  `Content-Digest`.
- The peer signs its response. The response signature covers the status, the response's
  `Content-Digest`, and the request's signature through the `req` parameter, so a response answers
  exactly one request.
- The receiver refuses a `created` time more than 60 s old or more than 5 s in the future. It
  inserts each nonce under a unique key before acting, so two copies of one request change state at
  most once, and keeps each nonce for 70 s.
- A verified peer becomes a `host` principal.

The host key and the trust list:

- **A separate host key.** impd makes an Ed25519 key of its own, `<data>/identity/host-key.pem`
  (PKCS8, `0600` in a `0700` folder), at its first start. The broker's identity key stays the
  broker's. The type is `HostKeyIdentity`, because `HostIdentity` names the VM facts in
  `vm/sleep/vm-identity.ts`. A backup never holds the key.
- **The key document carries the host's ID.** A host's public key is a JWK with exactly
  `kty: 'OKP'`, `crv: 'Ed25519'`, `x`, `alg: 'EdDSA'`, `use: 'sig'` and `kid: 'host:<hostId>'`, and
  the issuer is the `kid`. `x` is the one canonical spelling of its 32 bytes, unpadded base64url,
  since another spelling of the same bytes would give another thumbprint. Any other member, the
  private `d` too, fails the schema.
- **The table.** `trusted_issuers` holds `issuer` (the primary key), `kind` (`host`; `controller`
  comes later), `name` (unique), `keys` (a JSON array of JWKs) and `created_at`, `url`, which stays
  empty until `hosts.trust` gets one, and `is_grants_kept`, which is 0 until `hosts.trust` gets
  `isGrantsKept` and says whether an imp that the host moves here over a set keeps its grants.
- **One key per issuer for now.** Trusting the same name, issuer and key again changes nothing but
  `isGrantsKept`. A name or an issuer already stored with anything different fails with `CONFLICT`:
  untrust first. impd refuses to trust itself with `BAD_REQUEST`.
- **The operator moves the key.** The CLI never fetches a peer's key. It prints the issuer and the
  thumbprint, computed from the exact document it sends, on stderr before the write.
- **Access.** `hosts.readKey` is open to any caller, as `identity.jwks` is. `hosts.list` takes
  `read` on the host, and `hosts.trust` and `hosts.untrust` take `manage` on the host. A tailnet
  rule with `manage` and no imp patterns is the operator's grant of the whole host, as it is for
  `tokens.create`. Each write runs the credential check first in its transaction.
- **A database restore on the same host brings back the trust list as of the copy**, as it brings
  back the tokens. A backup restore onto a new host brings no trust: it reads no trust row, and the
  new host has a key of its own, so each peer trusts it again.
- **A trusted host has a URL.** `hosts.trust` takes the host's `url`, a bare http or https origin
  that is a literal tailnet address with no credentials, path, query or fragment. The sender checks
  it again before each dial and follows no redirect. Trusting a host also lets it open a move on
  this host, with `POST /move/open`, so trust only a host whose operator you trust to send imps
  here.
- **A peer call is signed by one trusted key.** The four peer routes, `offer`, `receive` (the
  stream's parts and finish), `commit` and `abort`, and the `open` call of a move over a set, take
  only a request that a key of a `trusted_issuers` row signed, with the issuer as the `keyid`. The
  signature must cover the method, the target URI, and `Content-Digest`, and each of the
  `Imp-Move-Ticket`, `X-Imp-Move-Part` and `X-Imp-Move-Finish` headers that the request carries. The
  `open` call carries no ticket. A request that fails here gets an unsigned answer and writes no
  nonce, so a host that is not trusted cannot fill the nonce table.
- **A sender serves its set over two more signed routes.** `GET /move/set/index` and
  `GET /move/set/blob/<sha256 hex>` answer the host that the sender's ticket names, for the set
  `move/<ticketId>`, under the same signature, ticket and nonce checks as the four routes, and
  `decide()` with the `fetch` call, which the ticket's phase allows only while it is `open` or
  `fetched`. A read of a blob outside the index's closure gets a signed `404`. A read more than a
  day after the send was made gets a signed `410`. A blob's answer is signed before its body, with a
  `Content-Digest` that comes from the digest in the path, and the reader hashes the bytes it takes.
  A reader that gets no byte for 60 seconds fails the fetch.
- **A sender answers four more signed calls on its own ticket.** `POST /move/send/accept`,
  `/move/send/abort`, `/move/send/ask` and `/move/send/done` take an empty body and the
  `Imp-Move-Ticket` header, and check the ticket against the sender's `move_send_tickets` in place
  of the receiver's `move_tickets`. Each answers `{ outcome, phase }`, signed. `decide()` takes
  `isAllowedNow` from the phase table in [Moves](./moves.md#phases), and `survivesExpiry` is true
  for `ask` and `done`. A call the phase does not allow gets a signed `403`, and a call on an
  expired ticket that does not outlive it gets a signed `410`.
- **The checks run in this order:** the tailnet address, the signature, that the path is one of the
  four peer routes, the four sender calls or the two set reads (an unknown one gets a signed `404`),
  the ticket's secret, the ticket's issuer against the signer, the nonce, the body against its
  `Content-Digest`, then `decide()`. The signature is checked against this host's own peer URL with
  the request's path and query, never the URL the server saw, which a proxy can rewrite. A repeated
  nonce is refused with `CONFLICT`. impd keeps at most 20,000 live nonces per issuer, and refuses
  more with `TOO_MANY_REQUESTS`.
- **A ticket belongs to one host and one project.** `moves.receive` takes the sender's issuer as
  `from`, and `moves.send` and `moves.resume` take the target's as `peer`. A trusted host that
  presents a ticket made for another host is refused, and so is a stream whose header names another
  project than the ticket's.
- **A part is 4 MiB.** The part size was measured by moving a 4 GiB disk of random bytes between two
  test impds, three times at each of 4, 16 and 64 MiB through the `partBytes` override, with the
  target's body limit raised to fit the largest part. The medians of the stream time were 42.2 s at
  4 MiB, 42.3 s at 16 MiB and 43.3 s at 64 MiB, so all three are within 5% of the fastest. The
  smallest size within 5% of the fastest is used, which also holds the least memory on each side.
- **A part reaches no reader before its digest matches.** The target reads a part whole, compares it
  with its `Content-Digest`, and passes it on only when the two agree. A part that differs stages
  nothing. A stream writes its receipt only after its finish request passes its own checks, so a
  finish whose digest differs ends the stream and leaves no receipt.
- **The `host` principal holds no grants.** `decide()` allows a peer call by its `move` target
  alone: the ticket's host is the caller, and the step has not expired or is one that outlives its
  ticket. The API audit log records the call with the actor `host` and the name the operator gave
  the host.
- **Untrusting a host ends its streams.** `hosts.untrust` fails each open stream of that issuer, and
  each write of a move checks the key again in its own transaction.
- A controller signs a host credential for a host key with its own key, and the request carries that
  credential. impd checks that credential against the same bundle, in the same way.

## Constraints

- `decide()` reads no database and no clock. Its callers read every fact first.
- Every API call, SSH session, MCP call, dashboard call and move peer call goes through `decide()`.
- A reused slot never sees a previous imp's grants, tunnels, flows or rate buckets, because each of
  them is keyed by a `leaseId` that `releaseSlot` retires and drains first.
- A tailnet address earns a peer host no trust: the target needs a signature from a trusted key as
  well. A send goes only to a peer URL that is a literal tailnet address, over HTTPS or plain HTTP,
  because impd trusts the tailnet to keep the disk stream private. The target refuses a peer that
  its connected socket does not show on the tailnet.

## Decisions

- **Identities are an issuer and a subject.** Joining a fleet adds an issuer and renames nobody.
- **One pure `decide()`.** To add a principal kind, write one Authenticator. To add an attribute,
  add one Selector field.
- **Libraries for the crypto.** `jose` signs and checks every JWS and JWKS and computes key
  thumbprints, in place of the broker's own JWT code. Move requests use RFC 9421 with
  `Content-Digest`.
- **Conditions on grants come later, in CEL.** When a grant needs a rule that a selector can't
  express, give the grant a `cel` condition, which impd evaluates with `@marcbachmann/cel-js`, and a
  one-sentence `note` on what the condition means. Build none of it until a grant needs one.
- **A lease names a guest.** [Guest network](./guest-network.md) defines the lease.

## Builder decides

- The RFC 9421 library. When no maintained library passes the RFC's own test vectors, the builder
  writes the signing base on WebCrypto and tests it against those vectors.
- The table layout for grants, issuers and seen nonces.
- How `explain` prints an imp's owner and project.
- The PR order, as long as every caller is on `decide()` before the part is done.

## Out of scope

- Workload identity tokens that guests present to outside services. Build them later on the `imp`
  principal and the `self` grant, which `decide()` handles from the start.
- Users and projects as managed objects. A controller owns them; impd only stores the names on imps.
- Key rotation for host keys, beyond `TrustedIssuer` holding more than one key.

## Code placement

```text
packages/api/src/schemas/          imp-ref, principal, access-grant schemas, isGrantMatching
packages/daemon/src/platform/principal/   Principal, Target, decide(), selectors
packages/daemon/src/identity/
  auth/      Authenticators and authenticate()
  trust/     TrustBundle, host identity, request signing
packages/daemon/src/host-net/      GuestAttribution
```

## Chaos and explain

- Run a chaos case that destroys an imp and creates another in its slot while a guest holds open
  broker tunnels, queued connections and resolver grants. No tunnel, grant or flow of the first imp
  reaches the second.
- Run a chaos case that sends one signed move request twice at once, and across a restart. State
  changes once.
- Run a chaos case that removes a token while its stop, sleep or destroy request waits on the imp's
  lock after `decide()`. The call fails with `UNAUTHORIZED`, the imp keeps its state, and the audit
  row holds the code. It runs in process in the unit run, where a test can hold the lock; the
  end-to-end chaos suite can't pause a request at the lock.
- `explain` shows an imp's owner, project and labels, and for a refused call, the closest grant.
