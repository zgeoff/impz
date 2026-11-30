# Identity, names and authorization

- **Status:** draft

Every procedure takes an imp by ID or by name, and names can sit in a project. Every caller becomes
one `Principal`, an issuer and a subject with a list of grants, and one pure function, `decide()`,
answers every call. The broker and the resolver learn which imp a guest connection came from through
its slot lease. Hosts trust each other through pinned keys, and a fleet controller later becomes one
more trusted issuer.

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
// → the imp with project 'shop' and name 'pr-142'
```

```ts
// @impz/api. One validated string on the wire, so the JSON Schemas stay a string.
const ImpRefSchema = z.string().refine(isImpRef, 'an imp ID, a name, or project/name');

type ImpRef =
  | { readonly kind: 'id'; readonly id: string } // a UUIDv7, 36 characters; no name is that long
  | { readonly kind: 'name'; readonly project: string | null; readonly name: string };

// The field keeps the name `name` until the next major version, which renames it `imp`.
const ImpRefInputSchema = z.object({ name: ImpRefSchema });
```

- A plain name means the imp with no project. It never falls back to an imp in a project.
- An imp in a project gets `<name>.<project>.<domain>` as its host name. An imp with no project
  keeps `<name>.<domain>`. The guest's hostname stays the bare name.
- The imps table gains `owner`, `project` and `labels`. Names are unique per project.

### Principals and grants

```ts
const token = await impz.tokens.create({
  grants: [{ scope: 'operate', on: { projects: ['shop'] } }],
});

decide({
  principal,
  scope: 'operate',
  target: { on: 'imps', imps: [shopPr142] },
  noGrantable: false,
});
// → { allowed: true, by: { scope: 'operate', on: { projects: ['shop'] } } }
```

```ts
// @impz/api
interface PrincipalId {
  readonly iss: string; // `host:<hostId>` for this impd; a controller's URL later
  readonly sub: string; // `token:<id>`, `ssh:<fingerprint>`, `tailnet:<login>`, `grant:<id>`, `imp:<id>`
}

// Every listed dimension must match; an absent one matches all.
interface Selector {
  readonly projects?: readonly (string | '-')[]; // '-' is no project
  readonly owners?: readonly PrincipalId[];
  readonly labels?: Readonly<Record<string, string>>; // each pair must be on the imp
  readonly names?: readonly string[]; // name globs from tokens made before grants; matches only imps with no project
}

interface Grant {
  readonly scope: Scope;
  readonly on: 'all' | 'self' | Selector; // 'self' reaches only the principal's own imp
}
```

```ts
// daemon identity/policy. Pure and synchronous: every fact it needs is in the request.
interface Principal {
  readonly id: PrincipalId;
  readonly kind: 'token' | 'dashboard' | 'ssh' | 'tailnet' | 'oauth' | 'service' | 'host' | 'imp';
  readonly display: string; // for messages and the audit log
  readonly grants: readonly Grant[];
  readonly grantable: readonly GrantableSecret[];
  readonly imageRefPrefix: string | null;
  readonly credential: Credential; // what proved the identity, for revocation and audit
  readonly expiresAt: number | null;
  readonly impId: string | null; // set for an `imp` principal; `self` reads it
}

interface ImpAttributes {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly owner: PrincipalId;
  readonly labels: Readonly<Record<string, string>>;
}

type Target =
  | { readonly on: 'any' }
  | { readonly on: 'host' }
  | {
      readonly on: 'imps';
      readonly imps: readonly ImpAttributes[];
      readonly creates: PlannedImp | null;
    }
  | { readonly on: 'create'; readonly creates: PlannedImp }
  | { readonly on: 'image'; readonly ref: string | null; readonly held: ImpAttributes | null }
  | {
      readonly on: 'grant';
      readonly imps: readonly ImpAttributes[];
      readonly secretGeneration: string | null;
    }
  | { readonly on: 'move'; readonly peer: PrincipalId; readonly ticketId: string };

type Decision =
  | { readonly allowed: true; readonly by: Grant }
  | { readonly allowed: false; readonly message: string; readonly reason: ForbiddenReason | null };

declare function decide(request: AccessRequest): Decision;
```

- The implementer middleware resolves every imp reference in the input, builds the `Target`, calls
  `decide()`, and hands the resolved `ImpAttributes` to the handler in its context. A handler never
  resolves a name again.
- `imps.list` and the event streams filter with the same grants.
- An imp's owner is the principal that created it, never a value from the input. Imps that existed
  before owners get `{ iss: 'host:<hostId>', sub: 'owner' }`.
- A token made before grants keeps its `imps` name patterns as one `names` grant at its old scope,
  until the next major version.

### Authenticators

```ts
// daemon identity/auth. authenticate() runs these in order and takes the first answer that isn't 'absent'.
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

The chain holds bearer tokens, the dashboard session, SSH keys, tailnet identity, OAuth through
better-auth, imp workload tokens, and signed host requests.

### Guest attribution

```ts
const lease = attribution.attributeConnection(socket); // SlotLease | null
const lease = attribution.attributeDatagram(source); // SlotLease | null
```

```ts
// host-net. Reads leases from GuestNetwork and never writes them.
interface GuestAttribution {
  readonly attributeConnection: (socket: Socket) => SlotLease | null;
  readonly attributeDatagram: (source: DatagramSource) => SlotLease | null;
}
```

- **Linux:** the source address is the slot's outside address. The host accepts that address only
  from the slot's veth: an nft rule drops a packet from a veth whose source is not that slot's
  `outsideIp`, and inside the namespace another rule drops a frame whose source is not the guest's
  address.
- **macOS:** every flow arrives from `imp-net`. The broker and the resolver accept a connection only
  when its peer pid is `imp-net`'s, and read the slot and the `leaseId` from its PROXY v2 header. A
  header whose `leaseId` is not the slot's current lease is refused before a byte of guest data is
  read.
- The broker and the resolver key every piece of per-guest state by `leaseId`, and the broker reads
  the lease again after the CONNECT head.

### Host trust

```ts
await impz.hosts.trust({ name: 'cobalt', key: peerJwk }); // run on each host
await impz.moves.send({ imp: 'shop/pr-142', to: 'cobalt' });
```

```ts
// daemon identity/trust
interface TrustBundle {
  readonly self: HostIdentity; // a stable host ID and an Ed25519 key in the state directory
  readonly findIssuer: (issuer: string) => TrustedIssuer | null;
  readonly addIssuer: (issuer: TrustedIssuer) => Promise<void>;
  readonly removeIssuer: (issuer: string) => Promise<void>; // also ends that issuer's sessions
}

interface TrustedIssuer {
  readonly issuer: string; // `host:<hostId>`, or a controller's URL later
  readonly kind: 'host' | 'controller';
  readonly keys: readonly JsonWebKey[];
}
```

- impd signs every request to a peer with HTTP Message Signatures (RFC 9421). The signature covers
  the method, the target URI, `Content-Digest` of the body, the `Imp-Move-Ticket` header, a
  `created` time and a nonce. The peer signs its response the same way.
- The receiver accepts a signature that is at most 60 s old, and refuses a nonce it has seen in that
  window. It keeps seen nonces in SQLite, so a restart doesn't reopen the window.
- A verified peer becomes a `host` principal, and `decide()` answers its move calls with a `move`
  target.
- A controller's key vouches for a host key through a signed host credential that the request
  carries. It is the same bundle and the same check.

## Constraints

- `decide()` reads no database and no clock. Its callers read every fact first.
- Every API call, SSH session, MCP call, dashboard call and move peer call goes through `decide()`.
- A reused slot never sees a previous imp's grants, tunnels, flows or rate buckets, because each of
  them is keyed by a `leaseId` that `releaseSlot` retires.
- The tailnet address range no longer decides trust between hosts. A send still needs HTTPS, or
  plain HTTP to a tailnet address, because the disk stream must stay private.

## Decisions

- **Identities are an issuer and a subject.** Joining a fleet adds an issuer and renames nobody.
- **One pure `decide()`.** A new principal kind is one Authenticator, and a new attribute is one
  Selector field.
- **Libraries for the crypto.** `jose` signs and checks every JWS and JWKS and computes key
  thumbprints, in place of the broker's own JWT code. Move requests use RFC 9421 with
  `Content-Digest`, in place of a JWT bound to the request.
- **Conditions on grants come later, in CEL.** When a grant needs a rule that a selector can't
  express, a grant gains a `cel` condition and a `note` that says in one sentence what it means,
  evaluated with `@marcbachmann/cel-js`. Nothing is built until a grant needs one.
- **Leases, not slots, name a guest.** [Guest network](./guest-network.md) owns the lease.

## Builder decides

- The RFC 9421 library, after a check of each candidate's maturity and tests.
- The table layout for grants, issuers and seen nonces.
- How `explain` prints an imp's owner and project.

## Out of scope

- Workload identity tokens that guests present to outside services. The `imp` principal and the
  `self` grant are what that design builds on.
- Users and projects as managed objects. A controller owns them; impd only stores the names on imps.

## Code placement

```text
packages/api/src/schemas/    imp-ref, principal, grant schemas
packages/daemon/src/identity/
  auth/      Authenticators and authenticate()
  policy/    decide(), selectors
  trust/     TrustBundle, host identity, request signing
packages/daemon/src/host-net/  GuestAttribution
```

## Chaos and explain

- A chaos case destroys an imp and creates another in its slot while a guest holds open broker
  tunnels and resolver grants. No tunnel, grant or flow of the first imp reaches the second.
- `explain` shows an imp's owner, project and labels, and for a refused call, the grant that came
  closest.
