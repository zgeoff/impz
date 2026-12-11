# Scoped GitHub App tokens

- **Decision records:** [0004](../decisions/0004-github-app-roles-are-secrets.md)

An agent's step in an imp gets only the GitHub access it needs: triage reads every repo, and a build
writes to one. Each `github-app` secret holds one role's permission set, each grant of it carries
the list of repos it covers, and the broker mints an installation token for that pair on demand. A
token covers only its repos for git, REST and GraphQL alike, so `gh pr` and `gh issue` work under a
narrow grant, which a path filter on `/graphql` can't give.

## Shape

```mermaid
flowchart LR
  caller[a client or impz grant] -->|"grants.add with scope"| impd
  impd -->|"the imp's grant: secret, generation, scope"| term
  guest[agent in the imp] -->|"CONNECT api.github.com"| term[TLS terminator]
  term -->|"read(secret, scope)"| cache[installation token cache]
  cache -->|"miss: JWT, permissions, repositories"| mint[GitHub token endpoint]
  term -->|"request with the scoped token"| github[GitHub]
```

## Contracts

### A role's permission set

```sh
impz secret add gh-build --kind github-app --client-id Iv1.0123456789abcdef --installation-id 4242 \
  --permissions contents=write,pull_requests=write,issues=write < app-private-key.pem
```

```ts
// @impz/api. …existing fields of GithubAppConfigSchema
type GithubAppConfig = {
  clientId: string;
  installationId: string;
  // left out: every permission the App has. Part of the binding, so a change needs --rebind
  // (docs/guides/connectors.md, "Rotate or rebind"). 1 to 64 keys matching /^[a-z][a-z_]*$/;
  // impd keeps no list of GitHub's names.
  permissions?: Record<string, 'read' | 'write' | 'admin'>;
};

// what secrets.list shows for a github-app secret, in place of expiresAt and refreshedAt
type GithubAppState = GithubAppConfig & {
  status: 'pending' | 'ready' | 'failed'; // the outcome of the last mint of any imp and scope
  lastMintAt: Date | null;
  // GitHub's status and impd's own words for it, such as 'HTTP 404 from GitHub'; never GitHub's
  // message, which can name a repo, because a caller that may read any imp may list secrets
  error: string | null;
};

// secret add when the test mint fails: a new code in IMP_ERRORS
// → MINT_FAILED, data: { status: 422, message: 'permissions: actions is not granted' }
//   status is null when GitHub answered 5xx, answered nothing, or the JWT could not be signed
```

### A grant's scope

```ts
await impd.grants.add({
  name: 's42-build',
  secret: 'gh-build',
  scope: { kind: 'github-app', repositories: ['widgets'] }, // or repositories: 'all'
  generation: '7', // from secrets.list; CONFLICT when the secret was rebound since
});
// → {}

await impd.grants.details({ name: 's42-build' });
// → [{ secret: 'gh-build', filter: null,
//      scope: { kind: 'github-app', repositories: ['widgets'] } }]
```

```ts
// @impz/api. A union keyed by the secret's kind; a later kind adds a member.
type GrantScope = GithubAppScope;

type GithubAppScope = {
  kind: 'github-app';
  // bare names in the installation's account, such as 'widgets'; 1 to 500 of them
  repositories: 'all' | string[];
};

// …existing fields of grants.add's input
type GrantAddInput = {
  name: ImpRef;
  secret: string;
  filter?: GrantFilter | null;
  generation?: string;
  scope?: GrantScope; // required when the secret is github-app, refused for every other kind
};

// grants.details's output. …existing fields of GrantSchema; grants.list keeps returning names
type Grant = {
  secret: string;
  filter: GrantFilter | null;
  scope: GrantScope | null; // null only for a secret of another kind
};
```

```sh
impz grant s42-build gh-build --repos widgets
impz grant s42-triage gh-read --repos all
```

### Moves and backups

```ts
// move header and backup manifest. …existing fields: grants (names), filteredGrants
// A list of its own, because an impd before 9.0.0 reads grants and filteredGrants only,
// so it drops a scoped grant instead of granting the whole installation.
type ScopedGrant = {
  secret: string;
  filter: GrantFilter | null;
  // a restore skips the grant when the scope holds a key or a kind this impd doesn't know
  scope: GrantScope;
  // the source secret's binding; a restore skips the grant when the target's secret differs
  // in any of the three, because a bare repo name means another repo in another installation
  clientId: string;
  installationId: string;
  permissions: Record<string, 'read' | 'write' | 'admin'> | null;
  // the GitHub repo ID of each repo name the grant's mints have seen; null before the first mint
  repoPins: { name: string; id: number }[] | null;
};
// scopedGrants: ScopedGrant[], default []
// grantsScoped: true from 9.0.0, so grants and filteredGrants hold no github-app grant;
// an impd before 9.0.0 ignores it, and a reader reads a missing one as false
```

### The token cache

```ts
const token = await tokens.read(impId, secret, scope);
// → { kind: 'token', value: 'ghs_…', expiresAt: new Date('2026-12-10T02:00:00Z') }
//   or { kind: 'failed', status: 422, error: 'There is at least one repository that does not exist or is not accessible…' }
//   a failure reaches the guest as a 502 whose body holds GitHub's status and message

// network/broker. Adapter: GitHub's POST /app/installations/{id}/access_tokens; a fake for tests.
interface InstallationTokens {
  read(impId: string, secret: SecretRecord, scope: GrantScope): Promise<MintedToken | MintFailure>;
  drop(impId: string, secret: SecretRecord, scope: GrantScope, value: string): void; // after a 401
}
```

### Strict inputs

An impd that drops a field it doesn't know would drop `scope` or `permissions` and grant the whole
installation. Every input refuses unknown fields instead.

```ts
await impd.grants.add({
  name: 's42-build',
  secret: 'gh-build',
  scopes: { kind: 'github-app', repositories: 'all' },
});
// → BAD_REQUEST: unrecognized key "scopes"
```

## Constraints

**Minting**

- The cache key is the imp's ID, the secret's name, its generation and its scope with the repo names
  sorted. A token minted for one key never serves a request under another, so one imp can never
  spend or revoke another imp's token.
- The terminator checks the grant's path filter before it asks for a token, so a request outside the
  filter never causes a mint.
- impd serves a cached token only while it has more than 10 minutes left, and otherwise mints a new
  one. When that mint fails, impd keeps serving the old token until it expires, and mints for that
  key again only after the 30 seconds below.
- Requests that arrive together for one key share one mint.
- For 30 seconds after a failed mint, impd calls GitHub for that key again for no request. A request
  that finds no live token in that time gets a 502 that carries GitHub's status and message.
- When the upstream answers 401, impd drops that token, whether or not the request had a body. It
  mints once more and sends the request again once only when the request had no body. A 401 forces a
  new mint for one key at most once in 5 minutes; inside that window the 401 goes back to the guest.
- Before a 401 retry mints and again before it sends, impd checks that the imp's grant is the one
  the request was admitted under and that its filter still allows the request. When the grant
  changed, the guest gets the 401.
- impd keeps a mint's token only when the secret's generation and value file are the ones the mint
  started with, and while the imp still holds the grant. After a mint, the terminator reads the
  imp's grant again, and sends the request only when the grant's secret, generation, scope and
  filter are all the ones it read before the mint.
- When a grant's scope changes or the grant is removed, impd drops that imp and secret's cached
  tokens for every other scope in the same write as the grant, before any request reads the new
  grant.
- impd checks GitHub's answer to every mint. Its `permissions` must equal the secret's set when the
  secret has one, apart from a `metadata: read` that GitHub adds when the set leaves `metadata` out.
  Its `repositories` must equal the scope's list when the scope has one. A difference counts as a
  failed mint, and impd uses no token from that answer.
- impd records each repo's GitHub ID from the first mint for a grant's scope. A later mint whose
  answer gives another ID for a name counts as a failed mint, so a repo renamed, with its old name
  given to another repo, is never reached through the old grant.
- A mint for `repositories: 'all'` sends no `repositories` field. impd never sends an empty
  `repositories` list.
- A mint sends the secret's `permissions` when the secret has them, and no `permissions` field
  otherwise. impd never sends an empty `permissions` object, which GitHub reads as every permission.
- impd never writes an installation token to disk. The value file of a `github-app` secret holds the
  private key and the outcome of the last mint.
- Every mint for a stored secret writes its outcome to the secret's status. The test mint of a
  refused `secret add` writes nothing.
- At start, impd rewrites each `github-app` value file that holds an installation token, without the
  token, including a file it keeps aside because no secret names it.
- When a failed mint leaves no token to add, the terminator records a refused request with the audit
  reason `mint-failed`, the imp, and GitHub's status and message. GitHub's message goes only to the
  audit row and the guest's 502. The audit row is where the owner finds which imp and scope failed.
- A rebind or a removal of the secret stops every token under the old generation from serving a
  request. A `--replace` drops the secret's cached tokens.

**Secrets**

- `secret add` of a `github-app` secret, with or without `--replace`, mints a test token with the
  key and permission set it would store, with no `repositories` field. When the test mint fails,
  impd stores nothing and answers with `MINT_FAILED`, so a failed `--replace` leaves the old secret
  as it was.
- A `--replace` that changes the permission set fails with `binding_changed` unless it also has
  `--rebind`, the same as a change of hosts. impd compares permission sets by key and value, so the
  order a caller writes them in never counts as a change.
- `impz secret refresh` of a `github-app` secret mints a test token, records the outcome, and exits
  1 unless the status is `ready`.
- The OAuth refresher handles only `oauth` secrets.

**Grants**

- A grant of a `github-app` secret without `scope` fails with `BAD_REQUEST`, and its message names
  `scope`.
- A grant with `scope` on a secret of another kind, or with a `scope.kind` that differs from the
  secret's kind, fails with `BAD_REQUEST` naming both kinds.
- A repo name holds only letters, digits, `.`, `_` and `-`, up to 100 characters. A name with a `/`
  fails with a message that says to drop the owner.
- Every grant call sets the scope it sends, so granting again replaces the old scope.
- The path filter, when a grant has one, applies on top of the scope.
- The migration to 9.0.0 sets `scope` to `'all'` on each existing grant of a `github-app` secret.
- A fork copies each grant's scope unchanged.

**Moves and backups**

- A move or a backup puts each grant that has a scope in `scopedGrants` only, never in `grants` or
  `filteredGrants`.
- A move or a backup sets `grantsScoped: true` on each imp.
- A move over an artifact set restores its grants only onto a target that trusts the source with
  `--grants`; a stream and a backup restore them unasked.
- When `grantsScoped` is missing, as in a backup or a move made before 9.0.0, a restore gives a
  grant in `grants` or `filteredGrants` `repositories: 'all'` when the target's secret is a
  `github-app` secret. That is what the grant covered when it was saved. A call to `grants.add`
  without a scope still fails.
- When `grantsScoped` is true, a restore skips a grant in `grants` or `filteredGrants` whose target
  secret is a `github-app` secret, and reports it skipped. The source's secret of that name was of
  another kind.
- A restore skips a scoped `github-app` grant, and reports it skipped, when the target's secret of
  that name has another client ID, installation ID or permission set than the source's. The restore
  compares them in the transaction that writes the grant.
- A restore keeps a scoped grant's `repoPins`, so a mint on the target refuses a repo name that now
  points at another repo ID.
- Outside a grant's scope, impd reads the move header and the backup manifest without refusing
  fields it doesn't know. They are stored data, not procedure inputs, and a refusal there would fail
  a whole restore over one grant.
- A restore skips a scoped grant, and reports it skipped, when its scope holds a key or a kind this
  impd doesn't know. The key could narrow the scope, and dropping it would restore the grant wider.
- Ship any change to the shape of a stored grant scope with a migration. An older impd then refuses
  the database at start, so it never reads a scope it would widen.

**Clients**

- The CLI and the Pulumi provider carry `permissions` on a `github-app` secret and `scope` on a
  grant. The Pulumi provider treats a change of `permissions` as a binding change, which needs a
  rebind.
- `system.features` reports `grantScopes: true` only once the permission set, the grant scope and
  the strict inputs are all built. The CLI and the Pulumi provider check it before they send
  `permissions` or `scope`.
- The scope union is in `@impz/api` from the change that adds `permissions`. Until grants carry a
  scope, the broker reads every `github-app` grant as `repositories: 'all'`.

**Inputs**

- Every procedure input refuses a field it doesn't define, with `BAD_REQUEST` naming the field.
  Outputs keep accepting fields a client doesn't know.
- A contract test fails on a procedure whose input schema accepts unknown fields.

## Decisions

- **Each role is a `github-app` secret with its own permission set, and a grant names only repos.**
  [0004](../decisions/0004-github-app-roles-are-secrets.md)
- **The scope is a field of its own, a union keyed by the secret's kind.** A grant's shape stays the
  same for every kind of secret, and a later kind adds a member to the union.
- **A grant of a `github-app` secret always carries a scope.** A grant without a scope fails, and
  never keeps or widens an old one.
- **The broker mints tokens on demand and keeps them in memory.** One stored token per scope would
  need a value file, a lock and a backoff entry per scope in the refresher.
- **Every procedure input refuses unknown fields.** An older impd then refuses a field that narrows
  a credential, instead of dropping it and granting more.
- **The work ships in 9.0.0,** so that every change that breaks older clients lands in one release.
  These are the grant scope, the change to `grants.details`, the change to a `github-app` secret's
  state in `secrets.list`, the `mint-failed` refusal and the strict inputs. The `MINT_FAILED` code
  and the `mint-failed` refusal follow the naming of their own lists.

## Designer's calls and assumptions

- **impd checks only the shape of a permission set.** GitHub knows which permissions the
  installation has and adds names over time. A copy of its list in impd would drift.
- **A failed mint is remembered for 30 seconds per key.** Without it, every request on a failing key
  calls GitHub.
- **A 401 forces a mint at most once in 5 minutes per key,** the same floor the OAuth refresher
  keeps. Without it, a guest that keeps hitting an endpoint that answers 401 mints a token per
  request.
- **A restore compares the client ID, installation ID and permission set.** A target secret with
  wider permissions, or in another installation, would otherwise widen the grant without anyone
  seeing it.
- **Every token is minted for one imp.** Two imps with the same grant mint a token each, about once
  an hour, so neither can revoke the other's token through GitHub's API.
- **A grant without `generation` takes the role as it is now.** A role is a name the owner defines,
  and a grant that arrives after a rebind is a grant of the rebound role. A caller that must pin the
  role sends `generation`.
- **`grants.list` keeps returning names, and `grants.details` carries the scope.** `grants.details`
  already returns each grant's filter, and the Pulumi provider reads it.
- **GitHub narrows a token to its repos and permissions over git, REST and GraphQL.** A check
  against a test installation with two private repos showed it:
  - a token with read permissions read both repos over REST, GraphQL, `gh pr list` and
    `git ls-remote`, and was refused `git push`, `gh pr create` and `gh issue create`;
  - a token with write permissions, scoped to one repo, did all seven on that repo, and got "not
    found" for each on the other;
  - GitHub answered 422 to a permission the installation lacks, to a level above the installation's,
    and to a repo outside the installation or one that doesn't exist;
  - GitHub minted a token for the whole installation for an empty `repositories` list, and a token
    with every permission for an empty `permissions` object.

  The builder runs the same checks through the broker before the PR that builds the grant scope
  merges.

## Accepted risks

- **The first request on a scope after a restart, or after its token expires, waits for a mint.** It
  reaches the agent as latency once an hour per scope, and nothing fails.
- **Each role's secret holds its own copy of the App's private key.** When the owner rotates the key
  and misses a copy, that role's next mint fails with GitHub's error, which `secret ls` shows. The
  owner fixes it with one `--replace`.
- **A token whose grantable list holds a secret may grant it on any repo the installation covers,
  `'all'` included.** The owner chooses which tokens get the secret on their list, and the audit
  shows what each imp did. Limits on a token's grants belong to the child-tokens work.
- **A client that skips the `grantScopes` check, against an impd before 9.0.0, gets the whole
  installation.** That impd drops `scope` and `permissions` without reading them. The owner's own
  clients check the flag, and the owner's hosts update to 9.0.0 through the release pipeline.
- **An impd before 9.0.0 that receives a move drops its scoped grants.** The agent in the moved imp
  gets refused on GitHub, and the owner's client grants the role again.
- **A restore from before 9.0.0 gives each `github-app` grant `'all'` without comparing bindings.**
  The old format holds only the secret's name, and that grant reached the whole installation when it
  was saved.
- **A GitHub outage longer than a cached token's remaining life fails requests.** The agent sees the
  502 with GitHub's error, and the next mint after the outage succeeds.
- **A repo name outside the installation fails only at the imp's first request.** `grants.add` makes
  no call to GitHub. The agent gets a 502 with GitHub's error, and the audit names the imp.
- **One failing scope marks the whole secret `failed` in `secret ls`.** The owner finds the imp in
  the audit, and the next successful mint for any imp sets it back to `ready`.

## Builder decides

- The names of internal functions, files and the migration.
- How the terminator and the 401 retry tell one token from the next.
- Where the failure memory and the share of one mint live.
- The wording of each error message.
- How `impz secret ls` and `impz grant ls` lay out permissions and scopes.

## Out of scope

- A permission set on a grant. A new role is a new secret.
- A shared layer for every kind of credential the broker derives. The scope union is the only place
  a later kind plugs in.
- Narrowing which repos a token may grant on.
- Egress rules for `box` imps, which keep their own method and path rules.
- Changes to `oauth` secrets beyond leaving the refresher to them.
