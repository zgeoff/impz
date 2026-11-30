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
// → the imp with project 'shop' and name 'pr-142', served at pr-142--shop.<domain>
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

- These fields take an `ImpRef`: every `name` input that names an existing imp, a fork's `source`,
  an image's `imp`, `secret.imp`, `network.imps[]` and an exposure's `name`. `imps.create`'s `name`
  and a fork's `name` are new names.
- A plain name means the imp with no project. It never falls back to an imp in a project.
- When an input carries both an `id` and an `ImpRef`, they must name the same imp, or the call fails
  with `BAD_REQUEST`.
- A name the caller may not see fails with the same `not_found` as a name that doesn't exist.
- An imp in a project is served at `<name>--<project>.<domain>`, one label under the existing
  wildcard certificate. An imp with no project keeps `<name>.<domain>`. The guest's hostname stays
  the bare name.
- A project name is 3 to 30 characters of `a-z`, `0-9` and `-`, with no leading, trailing or doubled
  `-`. An imp in a project needs a name of 3 or more characters with no `--`, so the host label
  splits one way.
- Labels are at most 32 per imp. Keys and values are 1 to 63 characters of `a-z`, `0-9`, `-`, `_`
  and `.`.
- The imps table gains `owner`, `project` and `labels`. Names are unique per project, with no
  project counted as one project.
- `imps.create` and a fork take `project` and `labels`. A fork's default is its source's project and
  labels, and its owner is the caller. `imps.update` changes `project` and `labels`.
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
  readonly sub: string; // `token:<id>`, `ssh:<fingerprint>`, `tailnet:<login>`, `grant:<id>`, `imp:<id>`
}

// Every listed dimension must match; an absent one matches all.
interface Selector {
  readonly projects?: readonly (string | '-')[]; // '-' is no project
  readonly owners?: readonly PrincipalId[];
  readonly labels?: Readonly<Record<string, string>>; // each pair must be on the imp
  readonly names?: readonly string[]; // name globs from callers made before grants; match only imps with no project
}

interface Grant {
  readonly scope: Scope;
  readonly on: 'all' | 'self' | Selector; // 'self' reaches only the principal's own imp
}
```

```ts
// daemon identity/policy. Pure and synchronous: every fact it needs is in the request.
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
  readonly grants: readonly Grant[];
  readonly grantable: readonly GrantableSecret[]; // as today; empty for oauth and service
  readonly imageRefPrefix: string | null; // as today
  readonly credentialId: string; // what proved the identity, for revocation and audit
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
  | { readonly on: 'any' } // a call that touches no imp, such as whoami
  | { readonly on: 'host' } // host settings, tokens, system info
  | {
      readonly on: 'imps';
      readonly imps: readonly ImpAttributes[];
      readonly becomes: ImpAttributes | null;
    } // becomes: after an update
  | { readonly on: 'create'; readonly creates: Omit<ImpAttributes, 'id'> } // create and fork; owner is the caller
  | { readonly on: 'image'; readonly ref: string | null; readonly heldBy: ImpAttributes | null }
  | {
      readonly on: 'grant';
      readonly imps: readonly ImpAttributes[];
      readonly secret: GrantableSecret;
    }
  | { readonly on: 'move'; readonly peer: PrincipalId; readonly ticket: MoveTicketFacts };

interface MoveTicketFacts {
  readonly id: string;
  readonly peer: PrincipalId; // the host the ticket was issued to
  readonly phase: MovePhase; // the move's phase, as artifacts.md#moves defines it
  readonly expiresAt: number;
}

type Decision =
  | { readonly allowed: true; readonly by: Grant }
  | {
      readonly allowed: false;
      readonly message: string;
      readonly reason: ForbiddenReason | null;
      readonly closest: Grant | null;
    };

declare function decide(request: AccessRequest): Decision;
```

- A grant allows a request when its scope ranks at or above the request's, and its `on` matches
  every imp the target names. For `imps` with `becomes`, a grant must match both the imp and what it
  becomes, so a caller can't relabel an imp out of reach of its own grants or into another's.
- When several grants allow a request, `by` is the first in the principal's order. A target that
  names several imps is allowed only when every imp is matched by some grant.
- A refusal's `closest` is the grant whose `on` matches and whose scope is too low, or failing that,
  the first grant whose scope suffices. `ForbiddenReason` keeps today's values.
- `decide()` allows a `move` target only when the peer is the ticket's peer, the ticket hasn't
  expired, and the [move's phase](./artifacts.md#moves) allows the call.
- The implementer middleware resolves every imp reference in the input, builds the `Target`, calls
  `decide()`, and hands the resolved `ImpAttributes` to the handler in its context. A handler never
  resolves a name again.
- A write that changes grants, secrets, an owner, a project or labels runs `decide()` again inside
  its transaction, on facts read in that transaction, as `create-checked-grant` does today.
- `imps.list` and the event streams filter with the same grants. A stream checks each event against
  the imp's attributes when the event is sent.
- An imp's owner is the principal that created it, never a value from the input. Imps that existed
  before owners get `{ iss: 'host:<hostId>', sub: 'owner' }`, which matches no principal, so an
  `owners` selector never reaches them. `all`, project and name grants do.
- Every caller made before grants keeps its scope and `imps` patterns as one grant: `'all'` for no
  patterns, and a `names` selector otherwise. This covers tokens, tailnet rules, OAuth and MCP
  grants, SSH keys, the dashboard and service callers.
- `tokens.create` takes `grants`, or the old `scope` and `imps`, never both. `tokens.list` and
  whoami return `grants`, and the old fields too until the next major version.
- The audit log records an imp's ID and its `project/name`.
- `decide()` and `Principal` replace `access-policy.ts`, `check-grantable.ts`, the image checks in
  `check-image-*.ts`, and the `Caller` type.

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
  readonly attributeDatagram: (source: DatagramSource) => SlotLease | null; // address and port, or a PROXY v2 header
}
```

- **Linux:** the source address is the lease's outside address, which the
  [guest network](./guest-network.md#outside-addresses) never gives two leases at once. The
  namespace drops a frame whose source isn't the guest's own address, and the host drops a packet
  from a veth whose source isn't that lease's outside address.
- **macOS:** every flow arrives from `imp-net`. The broker and the resolver accept a connection only
  when its peer's audit token is `imp-net`'s, and read the slot and the `leaseId` from its PROXY v2
  header. A header whose `leaseId` isn't an open lease is refused before a byte of guest data is
  read.
- Attribution returns `null` for a lease that is `retiring`, and the caller drops the input.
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
- A controller's key vouches for a host key through a signed host credential that the request
  carries. It is the same bundle and the same check.

## Constraints

- `decide()` reads no database and no clock. Its callers read every fact first.
- Every API call, SSH session, MCP call, dashboard call and move peer call goes through `decide()`.
- A reused slot never sees a previous imp's grants, tunnels, flows or rate buckets, because each of
  them is keyed by a `leaseId` that `releaseSlot` retires first.
- The tailnet address range no longer decides trust between hosts. A send still needs HTTPS, or
  plain HTTP to a tailnet address, because the disk stream must stay private.

## Decisions

- **Identities are an issuer and a subject.** Joining a fleet adds an issuer and renames nobody.
- **One pure `decide()`.** A new principal kind is one Authenticator, and a new attribute is one
  Selector field.
- **Libraries for the crypto.** `jose` signs and checks every JWS and JWKS and computes key
  thumbprints, in place of the broker's own JWT code. Move requests use RFC 9421 with
  `Content-Digest`.
- **Conditions on grants come later, in CEL.** When a grant needs a rule that a selector can't
  express, a grant gains a `cel` condition and a `note` that says in one sentence what it means,
  evaluated with `@marcbachmann/cel-js`. Nothing is built until a grant needs one.
- **Leases, not slots, name a guest.** [Guest network](./guest-network.md) owns the lease.

## Builder decides

- The RFC 9421 library. When no maintained library passes the RFC's own test vectors, the builder
  writes the signing base on WebCrypto and tests it against those vectors.
- The table layout for grants, issuers and seen nonces.
- How `explain` prints an imp's owner and project.
- Whether SSH and the dashboard move onto `decide()` in the same PR as the API.

## Out of scope

- Workload identity tokens that guests present to outside services. The `imp` principal and the
  `self` grant are what that design builds on.
- Users and projects as managed objects. A controller owns them; impd only stores the names on imps.
- Key rotation for host keys, beyond `TrustedIssuer` holding more than one key.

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
  tunnels, queued connections and resolver grants. No tunnel, grant or flow of the first imp reaches
  the second.
- A chaos case sends one signed move request twice at once, and across a restart. State changes
  once.
- `explain` shows an imp's owner, project and labels, and for a refused call, the closest grant.
