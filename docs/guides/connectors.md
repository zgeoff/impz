# Credential connectors

Let an imp's agent use API tokens without holding them. Add the token with `impz secret add`, grant
it with `impz grant`, and check its use with `impz audit`.

A coding agent in an imp needs API tokens for GitHub, Anthropic or npm. If the guest holds them,
anything that runs there can read them and send them anywhere. With connectors, impd holds the
token, and a broker on the host adds it to the imp's requests for that service. The guest holds only
a placeholder, and so do its disk, its memory snapshots, its checkpoints and its forks.

```sh
impz secret add gh --preset github    # paste the token at the prompt, or pipe it in
impz grant box gh
impz exec box -- gh api user          # works; the token never enters the guest
impz exec box -- git push             # also works, over https://github.com
impz audit box                        # what the broker sent with the token
impz revoke box gh
```

## Secrets and grants

| Command                                                                                                           | What it does                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `impz secret add <name> --preset <preset>`                                                                        | Stores a secret with a [preset's](#kinds-and-presets) hosts. The value comes from stdin or a prompt that does not echo, never from a flag.                                                 |
| `impz secret add <name> --kind <kind> --hosts <hosts>`                                                            | Stores a `static` or `oauth` secret for the hosts you name ([kinds and presets](#kinds-and-presets)).                                                                                      |
| `impz secret add <name> ... --identity`                                                                           | Also adds a signed `Imp-Identity` header that names the imp ([imp identity](./imp-identity.md)).                                                                                           |
| `impz secret add <name> ... --replace`                                                                            | Replaces the value of a secret that exists, for a rotation. Other hosts, headers or permissions need `--rebind` too ([rotate or rebind](#rotate-or-rebind)).                               |
| `impz secret add <name> --kind github-app --client-id <id> --installation-id <id> [--permissions contents=write]` | Stores a GitHub App's private key, which comes from stdin, with the permissions its tokens get. impd mints GitHub installation tokens from it ([GitHub App secrets](#github-app-secrets)). |
| `impz secret ls`                                                                                                  | Lists each secret's kind, state, permissions, hosts and imps. It never shows a value.                                                                                                      |
| `impz secret refresh <name>`                                                                                      | Refreshes an [oauth](#oauth-secrets) secret, or mints a [GitHub App](#github-app-secrets) secret's token, now. It exits 1 unless the secret is `ready` afterwards.                         |
| `impz secret rm <name>`                                                                                           | Deletes a secret and revokes it from every imp.                                                                                                                                            |
| `impz grant <imp> <secret>`                                                                                       | Lets the imp use the secret.                                                                                                                                                               |
| `impz grant <imp> <secret> --methods GET --paths '/v1/**'`                                                        | Lets the imp use the secret only for those methods and paths ([narrow a grant](#narrow-a-grant)).                                                                                          |
| `impz grant <imp> <app-secret> --repos widgets,gadgets`                                                           | Lets the imp use a GitHub App secret for those repos, or for every repo with `--repos all` ([GitHub App secrets](#github-app-secrets)).                                                    |
| `impz revoke <imp> <secret>`                                                                                      | Takes it away. A request under way finishes, and every later request gets no credential ([after a revoke](#after-a-revoke)).                                                               |
| `impz grants <imp>`                                                                                               | Lists the secrets granted to the imp, with the repos of each.                                                                                                                              |
| `impz grants <imp> --filters`                                                                                     | Lists them with the methods, paths and repos each one covers.                                                                                                                              |
| `impz audit [imp] [--limit n]`                                                                                    | Lists the requests the broker sent with a credential, newest first. `--kind api` lists the calls that changed impd instead ([events](./events.md#the-api-audit-log)).                      |
| `impz audit [imp] --kind refused`                                                                                 | Lists the requests the broker refused, newest first, each with its reason.                                                                                                                 |

A secret name is a lowercase letter followed by up to 30 lowercase letters, digits or hyphens, as an
imp name is. The value of a `static` or `oauth` secret, a preset included, is printable ASCII
without spaces, which every API token and refresh token is. The value of a `github-app` secret is
the App's private key, a PEM file of several lines ([GitHub App secrets](#github-app-secrets)).

An imp holds one credential per host, so impd refuses a grant for a host that another of the imp's
grants covers. impd checks for the clash and makes the grant in one transaction, so two grants at
once cannot both pass.

`impz rm` takes the imp's grants with it. Its audit rows stay under its name, and so does the row of
a request that ends after the imp is gone. `impz audit` with no imp lists them.

A fork copies the grants of its source, as it copies the disk, from the live disk or from a
checkpoint alike. What it copies depends on who forks:

- A host-wide caller (the root token, or a token with no imp patterns) copies every grant of the
  source.
- A token with imp patterns copies only the grants it could make itself, and that is none. A token
  with no grantable list can grant none, and a token with one cannot fork
  ([granting secrets](./tokens.md#granting-secrets)).

impd checks each grant, and the clash with what the fork holds by then, in the one transaction that
copies them. The fork's answer lists each grant it did not get in `grantsNotCopied`, with the reason
`not-grantable`, `clash` or `no-secret`. When the copy fails as a whole, the fork still exists with
none of the grants, and `grantsError` says so; impd logs the cause. `impz fork` prints each one as a
warning and exits 0, as the fork exists. A copied grant is the fork's own: a revoke on the source
does not reach its forks, so revoke the secret from each fork too (`impz grants <fork>` lists them).

Only a host-wide token, a `manage` token with no imp patterns, makes grants, unless the token was
given a list of secrets to grant to its imps ([granting secrets](./tokens.md#granting-secrets)).

### After a revoke

The broker decides each request on its own: it looks up the grant, the rule and the value file when
the request arrives, not when the connection opens. After a revoke, the broker stops the TLS
terminator (see [how it works](#how-it-works)) for that imp and host. A request already under way on
it finishes, then its connections close, and the next request opens a new one: a plain tunnel, with
no credential. A request that reaches a terminator between the revoke and its stop finds no grant
and gets a 403 `no credential is granted for <host>`.

### Narrow a grant

A grant covers every method and path on its secret's hosts unless it carries a filter. With a
filter, the broker adds the credential only to a request whose method is one of the filter's methods
and whose path matches one of its path patterns. A filter may hold methods, paths or both, and a
list it leaves out allows any method or any path.

```sh
impz grant box gh --methods GET,HEAD --paths '/repos/*/*/issues,/repos/*/*/issues/**'
impz grant box claude --methods POST --paths /v1/messages
impz grants box --filters
```

`grants.add` on a grant that exists keeps its filter when the call leaves `filter` out, and replaces
it when the call gives one. `filter: null` clears the filter, so the grant covers the whole host
again.

A path pattern matches whole segments of the request's path, never part of one:

- A plain segment matches only itself, so `/v1/messages` matches neither `/v1/messages/` nor
  `/v1/messages-batch`.
- `*` matches any one non-empty segment, so `/repos/*/*/issues` matches `/repos/a/b/issues`.
- A last `/**` matches the rest of the path, which may be empty, so `/v1/**` matches `/v1` and
  `/v1/a/b`.

The broker matches the path after the URL parser has resolved its dot segments, and that path is the
one it sends upstream. A request on a filtered grant whose path holds an encoded `/` or `\` (`%2F`,
`%5C`) is refused, because the service could decode it into a segment break that the pattern never
saw.

On a filtered grant the broker drops the `X-HTTP-Method-Override`, `X-HTTP-Method` and
`X-Method-Override` headers, so a service that honours them cannot run a method the filter refused.
impd refuses a secret whose `--header` is one of these 3 names, because the credential would then
override the method.

A path filter does not narrow a GraphQL endpoint or the query string. A GraphQL service takes every
query and mutation on one path, so a grant for `POST /graphql` lets the imp send any operation the
credential allows. The broker never matches the query string, so a filter narrows what the
credential can do but not what data can leave on an allowed request.

A request outside the filter gets a 403 `the grant for <host> does not cover <method> <path>`, and
the broker never sends it upstream. The refusal is in `impz audit --kind refused` with the reason
`outside-filter`. The broker reads the filter with the grant on each request, so a changed filter
applies from the next request.

A fork copies each grant with its filter and scope, and a move and a backup carry them. A filtered
grant travels apart from the others, so an impd from before filters drops it on a move or a restore
rather than grant the whole host. A grant with a scope travels in a list of its own, with the
binding of its secret, so an impd from before scopes drops it rather than grant the whole
installation. A restore skips a grant, and prints it as skipped, in each of these cases:

- The grant has a scope, and the target's secret of that name has another client ID, installation ID
  or permission set.
- The grant's scope holds a field or a kind that the target's impd doesn't know. Without that field,
  the grant could cover more repos than it did.
- The grant has no scope, comes from 9.0.0 or later, and the target's secret of that name is a
  `github-app` secret. On the source, that secret was of another kind.

A move or a backup from before scopes brings back a grant of a `github-app` secret for every repo,
which is what it covered when it was saved.

Scopes and permission sets need an impd with `features.grantScopes`. An older impd drops `scope` and
`permissions` unread and grants the whole installation, so `impz grant --repos` and
`impz secret add --permissions` fail against one before they send anything.

Filters need an impd with `features.grantFilters`. An older impd drops the filter unread and grants
the whole host, so check `system.info()` before your client sends one. `impz grant` does that check
when it is given `--methods` or `--paths`, and against an older impd it fails before it grants
anything.

### Rotate or rebind

A secret's binding is its kind and its rules: hosts, headers, schemes, users and upstreams. The
binding of an [oauth secret](#oauth-secrets) also holds its token URL, client ID and token format,
and that of a [GitHub App secret](#github-app-secrets) also holds its client ID, installation ID and
permissions. impd compares permissions by name and level, so the order you write them in never
counts as a change. impd compares the rules in host order, so the same rules in another order are
the same binding.

impd gives each secret a generation, a value that a rebind changes. Each grant records the
generation of the secret it was made for, and the broker uses a grant only while the two match.
`secrets.list` shows each secret's `generation`.

- `--replace` with the same binding is a rotation. Only the value changes; grants and the
  [grantable lists](./tokens.md#granting-secrets) of tokens keep working.
- `--replace` with another binding fails with `CONFLICT`, `data.reason` `binding_changed`, and
  changes nothing. With `--rebind` (`rebind: true`), impd revokes the secret from every imp in the
  same transaction and gives it a new generation. The answer says how many grants it dropped
  (`droppedGrants`). Grant it again where it belongs; a token's list entry from before the rebind no
  longer covers it.

A rotation keeps the generation.

`grants.add` takes the `generation` you last read. When the secret's generation differs, it fails
with `CONFLICT` and grants nothing, so a rebind made since you read the secret never gets a grant
you meant for the old one. A call without `generation` grants whatever the secret is now.

A preset's hosts become the secret's rules when you add it. If a later impd changes the hosts of a
preset such as `github`, a plain `--replace` with that preset fails with `binding_changed`; add
`--rebind`. The placeholder variables are not part of the binding: a replace stores the ones it
gives and keeps the grants.

An impd without `system.info().features.secretRebind` drops `rebind` unread, takes a changed binding
with a plain replace, and keeps every grant. `impz secret add --replace` checks that feature, with
or without `--rebind`, and against such an impd it fails before it stores anything.

### Value files

Each value is a file of its own, named `<name>.<random>`, that impd never writes again. The one
exception is the file of an [oauth](#oauth-secrets) or [GitHub App](#github-app-secrets) secret: it
holds the refresh token or key, and the access token or the outcome of the last mint, as JSON. Each
refresh of an oauth secret and each mint of a GitHub App secret rewrites that same file in place
through a temp file, an fsync, a rename and an fsync of the directory, so a crash leaves the old
state or the new one. The secret's row holds the file's name, and a replace or a rebind switches the
row to a new one in the transaction that changes the rules. A request reads the row and then exactly
that file: it gets the old rules with the old value, or the new with the new. If the file is gone by
then, the request gets no credential (a 403); the broker never falls back to another file.

impd removes the file a replace or a delete displaced once the transaction commits, and only that
file, so a deleted secret's value does not stay on disk. The transaction also records that file, and
the record goes once the file does: if impd stops in between, or the removal fails, the next start
removes the file. A failed commit removes its new file and leaves the old one in place.

When impd starts, it never deletes a value file that no row and no removal record names. It moves
each one, temp files a crash left included, into `<data>/secrets/.orphaned/<start time>/`
(mode 0700) and logs
`INFO impd.broker kept secret value file <file>, which no database row names, in <dir>`. Such a file
is the value of a secret added after the database copy a restore put back, or of an add or a replace
that impd stopped in before its commit: that value was never stored, but its file was written. impd
does not read these files again. `impz gc` lists each directory as kind `secrets`, with how many
files it holds, and `impz gc --orphans` does not delete them without `--secret-files`.

After a database restore, recover the values first, because these files may hold the only copy of a
secret's value. Check each file, and add back with `impz secret add` any value you still need. Only
then run `impz gc --orphans --secret-files`, which deletes the directories and cannot be undone
([storage cleanup](./operations.md#storage-cleanup)).

### Restores

- A checkpoint restore, a sleep and a wake keep the grants the host has now: a grant revoked or
  rebound after the checkpoint stays gone.
- A backup restore re-creates the grants a backup lists, as fresh host-authorized grants against the
  current secrets: each one takes the secret's current generation, keeps its filter and scope, and
  passes the clash check. In some cases it skips a grant of a GitHub App secret
  ([narrow a grant](#narrow-a-grant)). A grant revoked after the backup is created again, so revoke
  it again if needed.
- Restoring the whole host database rolls back revocations. impz has no anti-rollback mechanism. The
  values of secrets added after the copy are kept aside at the next start
  ([value files](#value-files)), not deleted.

### Kinds and presets

A secret has one of three kinds, which `impz secret ls` shows: `static`, `oauth` and `github-app`.

A placeholder variable is an environment variable that the guest gets for each secret granted to it,
set to `imp-broker-placeholder`. Some tools refuse to run without a token: `gh` with none stops at
`gh auth login`. The broker drops whatever the guest sends in the header and sets the real value.
impd refuses an `--env` name that the broker sets itself, such as `HTTPS_PROXY`, because the
placeholder would replace it.

- A `static` secret takes `--hosts a.example.com,b.example.com`, with `--header` (default
  `authorization`), `--scheme bearer|basic|raw`, `--user`, `--env` (the placeholder variables, if
  any) and, for one host, `--upstream` ([no public name](#services-with-no-public-name)).
- An `oauth` secret takes the flags of `static` except `--upstream`, and its value is a refresh
  token ([oauth secrets](#oauth-secrets)).
- A `github-app` secret takes the hosts and headers of the `github` preset, and its value is a
  GitHub App's private key ([GitHub App secrets](#github-app-secrets)). The kind fixes its
  placeholder variables, `GH_TOKEN` and `GITHUB_TOKEN`, and takes no `--env`. It takes
  `--permissions`.

A preset is a named set of hosts and variables. When you add a secret with a preset, impd expands it
into a `static` secret, so `impz secret ls` lists that secret as `static`.

| Preset      | Hosts and headers                                                                                                            | Placeholder variables      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `github`    | `github.com`: `Authorization: Basic` for `x-access-token` (git over HTTPS); `api.github.com`, `uploads.github.com`: `Bearer` | `GH_TOKEN`, `GITHUB_TOKEN` |
| `anthropic` | `api.anthropic.com`: `x-api-key`                                                                                             | `ANTHROPIC_API_KEY`        |
| `npm`       | `registry.npmjs.org`: `Bearer`                                                                                               | `NPM_TOKEN`                |

A preset takes no `--hosts`, `--header`, `--scheme`, `--user`, `--upstream` or `--env`, and impd
refuses one given with any of them. `--kind` also takes the preset names and `custom`: `github`,
`anthropic` and `npm` add the preset of that name, and `custom` adds a `static` secret. So
`--kind github` stores the same secret as `--preset github`.

An impd without `system.info().features.secretPresets` refuses a preset and a `static` secret, and
drops `--env` unread, so `impz secret add` checks first and fails before it stores anything.

## Services with no public name

A `static` secret with `--upstream <origin>` sends its host's requests to that origin instead of
`https://<host>`. The host is only the name the guest uses, so it needs no DNS record: the broker
matches it from the `CONNECT`, gives it a leaf certificate from the host CA and swaps the credential
as for any granted host. The origin is `http` or `https` with an optional port, and no user name,
path, query or fragment; `https` is verified against the system roots.

1Password Connect runs on the machine that runs impd, behind a relay on the docker bridge. Add it,
and grant it:

```sh
impz secret add op-connect --kind static --hosts op-connect.imp.internal \
  --upstream http://172.17.0.1:18081
impz grant dev op-connect
```

In the guest, point the tool at the made-up host and give it the placeholder:

```sh
OP_CONNECT_HOST=https://op-connect.imp.internal
OP_CONNECT_TOKEN=imp-broker-placeholder
```

- `--upstream` needs `--kind static` and exactly one host.
- The credential goes to the upstream, so set only an address you trust. impd does not range-check
  it; the operator may point it at a service on the host on purpose. Only a caller that may add or
  replace secrets can set one.
- The `Host` header the upstream sees is its own authority, never the guest's. The audit row keeps
  the guest-facing host.
- The upstream is part of the binding ([rotate or rebind](#rotate-or-rebind)): changing, adding or
  removing it with `--replace` fails with `binding_changed` unless `--rebind`. A rebind or a revoke
  applies to the next request.
- `impz secret ls` shows `host -> upstream`. An impd without `system.info().features.secretUpstream`
  would drop the field and send the credential to `https://<host>`, so the CLI checks first and
  fails before it stores anything.

## OAuth secrets

A token that expires and is renewed from a refresh token cannot be a `static` secret: its value
would go stale. Kind `oauth` holds the refresh token in impd. impd exchanges it for an access token
at the token endpoint before the old one expires, stores each rotated refresh token, and the broker
sets the current access token on the granted hosts. The guest only ever holds the placeholder.

For example, Codex signed in with a ChatGPT account keeps its refresh token in `auth.json`:

```sh
jq -r .tokens.refresh_token auth.json | impz secret add codex --kind oauth --hosts chatgpt.com \
  --token-url https://auth.openai.com/oauth/token --client-id <Codex client ID> --token-format json
impz grant dev codex
```

| Flag             | Meaning                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------- |
| `--token-url`    | The token endpoint, `https` only. impd posts to it from the host, never from an imp.        |
| `--client-id`    | The client the refresh token was issued to.                                                 |
| `--token-format` | `form` (default, `application/x-www-form-urlencoded`) or `json` for the token request body. |

`--hosts`, `--header`, `--scheme`, `--user` and `--env` are as for `static`. The request carries
`grant_type=refresh_token`, `refresh_token` and `client_id`, and impd reads `access_token`,
`refresh_token`, `id_token` and `expires_in` from the answer. A field the answer leaves out keeps
its old value. The expiry is `expires_in`, else the `exp` of the access token if it is a JWT, else
unknown.

Add the secret from a refresh token you will not use again. The first refresh rotates it, so stop
using any other copy of the sign-in (a file, a password manager): it goes stale.

### Refresh schedule and states

impd checks every minute and once at start. It skips a secret that is waiting out a retry after a
failed refresh (see `pending` below), and refreshes any other secret when:

- it is `pending`, or has no access token: at once;
- its expiry is unknown: when the last refresh is more than an hour old;
- otherwise: when less than the smaller of 24 hours and half the token's lifetime is left. A
  240-hour token is refreshed with 24 hours left, so an impd stopped for an upgrade does not hand
  out an expired token.

A granted host's 401 can also trigger a refresh ([refresh after a 401](#refresh-after-a-401)).
`impz secret refresh <name>` (`secrets.refresh`) forces one now, waits for it and prints the result;
a refresh already running is the one it waits for. A refresh and a replace or a delete of the same
secret never run together.

| State         | Meaning                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`       | There is an access token. `impz secret ls` shows `ready until <time>`.                                                                                                                      |
| `pending`     | No refresh has worked yet. A transient error (a 5xx, a network error, a timeout, an answer impd cannot read) is retried after 1 minute, then 2, 4, 8 and 16 minutes, then every 30 minutes. |
| `needs_login` | The endpoint refused the refresh token for good: HTTP 401, `invalid_grant`, `refresh_token_expired`, `refresh_token_reused` or `refresh_token_invalidated`.                                 |

A transient error on a `ready` secret keeps the secret `ready` and its tokens, and sets the error.
After a permanent error impd stops refreshing; a `needs_login` secret whose access token is still
valid keeps sending it. Sign in again and run `impz secret add <name> ... --replace` with the new
refresh token, or `impz secret refresh <name>` to try once more.

When you add the secret, impd saves it, runs the first refresh, and answers when that refresh ends.
If the first refresh fails, impd still answers: `impz secret add` prints `pending` or `needs_login`
with the reason on stderr. The reason is a short code such as `invalid_grant` or `HTTP 503`, never a
response body.

A restore of an older database or value file brings back a refresh token the endpoint has already
rotated. It shows as `needs_login`; add the secret again with `--replace`.

The API shows an oauth secret's token URL, client ID, status, expiry, last refresh and error, and
`idClaims`: the payload of the ID token, without `at_hash`, `c_hash`, `nonce`, `sid` and `jti`.
These are identifiers such as an email or an account id, not credentials, but any token that can
list secrets (even a read token) sees them. A log line about a refresh says only whether the refresh
token rotated and when the access token expires.

### Refresh after a 401

A service can revoke an access token before its expiry: ChatGPT has answered 401 `token_expired` to
a Codex token days before the expiry it was issued with. The guest's own client cannot refresh,
because it holds only the placeholder, so impd refreshes for it.

When a granted host answers 401 to an oauth secret's access token, the broker asks impd to refresh
the secret. impd refreshes the secret only when three things hold: the secret is `ready`, no
transient error holds it back, and the access token the host refused is the secret's current one and
is at least 5 minutes old. A guest cannot drive refreshes this way: a secret gets at most one such
refresh every 5 minutes, whatever the guest sends.

When a request without a body got the 401 and a new token is in place, the broker sends the request
again once, with the new token, and the guest sees only that answer. The broker streamed the body of
any other request upstream and cannot send it again, so the guest gets the 401, and its next request
carries the new token. `impz audit` lists each send as its own row.

## GitHub App secrets

To let an imp use a GitHub App, add the App's private key as a `github-app` secret, then grant the
secret as for any other. The broker sets an installation token on the hosts of the `github` preset,
as it does for `--preset github`.

An installation token is the token that GitHub issues for one installation of the App. It expires
after 1 hour, so a `static` secret that holds one goes stale within the hour. A `github-app` secret
holds the key instead. When an imp's request needs a token, the broker signs a short-lived JSON Web
Token (JWT) with the key, trades the JWT at `api.github.com` for an installation token, and keeps
that token in memory for that imp. impd never writes an installation token to disk.

Find the client ID on the App's settings page on GitHub, and the installation ID at the end of the
URL of the installation's settings page. Add the key from stdin, then grant the secret:

```sh
impz secret add ci-app --kind github-app --client-id Iv1.0123456789abcdef --installation-id 4242 \
  < app-private-key.pem
impz grant dev ci-app --repos widgets,gadgets
```

Give a grant of a `github-app` secret the repos its tokens reach with `--repos`, as bare names in
the installation's account: `--repos widgets,gadgets` for a list of 1 to 500 repos, or `--repos all`
for every repo of the installation. `impz grant` fails without `--repos`, and a secret of another
kind takes no `--repos`. A name holds only letters, digits, `.`, `_` and `-`, up to 100 characters,
so a name with the owner, such as `acme/widgets`, fails: drop the owner.

Each secret is one role. To give a step less than the App can do, give the secret a permission set
with `--permissions`, and add one secret for each set you need, each with its own copy of the key:

```sh
impz secret add ci-read --kind github-app --client-id Iv1.0123456789abcdef --installation-id 4242 \
  --permissions contents=read,pull_requests=read,issues=read < app-private-key.pem
impz secret add ci-build --kind github-app --client-id Iv1.0123456789abcdef --installation-id 4242 \
  --permissions contents=write,pull_requests=write < app-private-key.pem
```

A token covers only the repos of its grant, over git, REST and GraphQL alike. `gh pr` and `gh issue`
work in an imp whose grant names one repo, and a request for another repo gets "not found" from
GitHub. Granting again replaces the scope. A path filter on the grant applies on top of the scope
([narrow a grant](#narrow-a-grant)):

```sh
impz grant dev ci-app --repos widgets --methods GET --paths '/repos/acme/widgets/**'
```

`impz grants dev --filters` shows each grant's repos beside its methods and paths.

| Flag                | Meaning                                                                                                                                                                                                                          |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--client-id`       | The App's client ID, which impd sets as the JWT's issuer.                                                                                                                                                                        |
| `--installation-id` | The installation to mint tokens for, digits only.                                                                                                                                                                                |
| `--permissions`     | The permissions every token of the secret gets, as `name=level` pairs: 1 to 64 names, each a lowercase name such as `pull_requests`, each level `read`, `write` or `admin`. Left out, a token gets every permission the App has. |

impd checks only the shape of a permission set. GitHub knows which permissions the installation has,
so it refuses a name or a level the installation lacks, and `impz secret add` fails with the status
and message GitHub gave and stores nothing. A token carries only the permissions of its secret over
git, REST and GraphQL alike.

The kind fixes the hosts, header and placeholder variables, so `impz secret add` refuses `--hosts`,
`--header`, `--scheme`, `--user`, `--upstream`, `--identity` and `--env` for it. The value is a
PEM-encoded private key, piped on stdin. `--replace` rotates the key. To change the client ID, the
installation ID or the permissions, add `--replace --rebind`.

### Test mint

`impz secret add` of a `github-app` secret, with or without `--replace`, first mints a test token
with the key and permission set it would store, and asks for every repo. When the mint fails, impd
stores nothing, so a failed `--replace` leaves the old secret as it was. The call fails with
`MINT_FAILED`, and `data` holds GitHub's `status`, which is `null` when GitHub answered 5xx or
nothing, or when impd could not sign with the key, and its `message`. `impz secret refresh <name>`
runs the same test mint for a secret that exists, records the outcome, and exits 1 unless the secret
is `ready`.

### Token life

impd mints a token when an imp's first request needs one, and again when less than 10 minutes of the
token remain. A token belongs to one imp, one secret generation and one scope, so one imp never uses
or revokes the token of another. A restart drops every token, and the next request mints a new one.

- Requests that arrive together for one imp, secret generation and scope share one mint.
- A failed mint keeps the current token serving until it expires. After a failed mint, impd calls
  GitHub again for that imp, secret generation and scope only after 30 seconds, and a request that
  has no live token until then gets a 502 whose body holds GitHub's status and message.
- The broker checks the grant's path filter before it asks for a token, so a request outside the
  filter never causes a mint.
- impd sends a grant's list of repos in the mint's `repositories`, and leaves the field out for
  `all`. It never sends an empty list, which GitHub reads as the whole installation.
- impd checks every answer: the permissions in it must equal the secret's, and the repos in it must
  equal the grant's list. A mismatch counts as a failed mint whose token impd never uses. GitHub
  gives every token read access to metadata, so impd accepts `metadata: read` in an answer when the
  secret's permission set leaves `metadata` out.
- impd records each repo's GitHub ID from the first mint for a grant's scope, and keeps it with the
  grant across restarts. A later mint whose answer gives another ID for a name counts as a failed
  mint, so the grant never reaches a repo that took a renamed repo's old name. Granting again with
  another scope, or removing the grant, drops the IDs.
- A token is kept only while the secret's generation and value file are the ones the mint started
  with and the imp still holds the grant. Removing a grant, a rebind, a `--replace` or a delete of
  the secret drops its tokens.
- A 401 from GitHub drops the token that got it. For a request without a body, the broker mints one
  new token and sends the request again once. For a request with a body, the guest gets the 401 and
  its next request mints a new token. The broker mints and sends again after a 401 at most once in 5
  minutes for one imp, secret generation and scope. Inside that time, the guest gets the 401.

A failed mint with no token to fall back on is a refused request: `impz audit --kind refused` lists
it with the reason `mint-failed`, the imp, and GitHub's status and message. The message goes only to
that row and to the guest's 502, because it can name a repo.

### State

`impz secret ls` shows each `github-app` secret's permissions and a state, from the last mint of any
imp:

| State     | Meaning                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------- |
| `pending` | No mint has run for the secret yet.                                                                         |
| `ready`   | The last mint worked. `secrets.list` shows when (`lastMintAt`).                                             |
| `failed`  | The last mint failed. The state names GitHub's status and impd's own words, such as `HTTP 404 from GitHub`. |

The state never holds GitHub's message. The audit row of the refused request names the imp whose
mint failed. The next mint that works, for any imp, sets the state back to `ready`. The state
outlasts a restart, because impd keeps it in the secret's value file beside the key
([value files](#value-files)).

Fix the key, the permissions or the installation, then run `impz secret add <name> ... --replace` or
`impz secret refresh <name>`.

`impz secret add --kind github-app` fails before it stores anything when impd lacks the kind, which
`system.info().features.githubAppSecrets` reports. Upgrade impd, then add the secret.

## How it works

```text
 guest (10.66.0.2)                        host container
 ┌───────────────────────┐   CONNECT     ┌──────────────────────────────────────────────┐
 │ curl, git, gh, node   │──────────────►│ broker front, 10.66.0.1:7081                 │
 │ HTTPS_PROXY=          │   api.github  │  ├─ granted host:443 ─► TLS terminator       │
 │  http://10.66.0.1:7081│   .com:443    │  │   (imp, host) on a unix socket, leaf from  │
 │ SSL_CERT_FILE=        │               │  │   the host CA, header set, then HTTPS     │──► api.github.com
 │  /etc/imp/broker-ca.pem               │  └─ any other host ─► plain tunnel           │──► example.com
 └───────────────────────┘               └──────────────────────────────────────────────┘
```

1. **The front port.** The broker listens on `IMP_BROKER_PORT` (default 7081) in the host container.
   Each guest reaches it on its own gateway address. The broker finds the imp from the connection's
   two ends: the peer must be a slot's guest address, and it must have dialled that slot's gateway.
   A [slot](../architecture/network/guest-networking.md#inside-link-and-outside-addresses) is the
   block of addresses that impd gives one imp. A guest that dials another imp's gateway gets
   nothing. Each imp has its own tap, the host's end of its network link, and strict reverse-path
   filtering on the taps drops a packet whose source address is not the sending imp's.
2. **Granted hosts.** A `CONNECT` to port 443 of a host that a grant covers goes to a TLS terminator
   for that imp and that host. It is a Bun server on a unix socket in `<data>/broker/run`, with a
   leaf certificate for the host. The terminator sends the request to `https://<host>` (or the
   rule's [upstream](#services-with-no-public-name)) plus the request's path. It never takes the
   host from the `Host` header or from the request line, and it refuses a `Host` header for another
   name. Responses come back as they are, compressed or not, and a redirect goes back to the guest.
3. **Other hosts.** A `CONNECT` to any other host is a plain TCP tunnel, with no TLS termination and
   no credential.
   - The broker resolves the name once, checks every answer, and dials the address it checked, so a
     DNS rebind cannot swap it.
   - It refuses loopback, private, shared (`100.64/10`, which holds the tailnet), link-local,
     multicast and reserved ranges, the blocked IPv6 ranges, and every address of the host
     container. It dials IPv6 only when the host gives imps IPv6. Without these checks, a tunnel
     would start inside the host container and reach impd's API, the wake proxy and other imps'
     ports.
   - The imp's [egress policy](../architecture/network/guest-networking.md#egress-and-dns) decides
     which hosts get a tunnel: `open` and `public` any, `box` those its list allows, `none` none. A
     tighter policy closes the tunnels it denies.
   - For a `public` imp, the broker refuses the addresses the imp's firewall refuses: the
     container's IPv4 networks, `IMP_EGRESS_DENY`, the networks of `IMP_HOST_ADDRESSES`, the IPv6
     documentation ranges, and an address that the host container reaches through an interface other
     than the default route's.
4. **The guest's variables.** Every exec in the container of an imp with a grant, and every command,
   shell and SFTP server that the [SSH gateway](./ssh.md) starts, gets `HTTPS_PROXY` and
   `https_proxy`, `NO_PROXY` for loopback, `NODE_USE_ENV_PROXY=1`, and `SSL_CERT_FILE`,
   `NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, `REQUESTS_CA_BUNDLE` and `CURL_CA_BUNDLE`, all pointing
   at `/etc/imp/broker-ca.pem`. An `outer` exec, which runs in the agent instead of the imp's
   container, gets none. Variables the caller sets win. impd adds these on the host side, so the
   agent protocol does not change.
5. **The CA bundle.** Before the first exec of each boot or wake, impd runs one exec as root that
   builds the bundle in the guest: the guest's own root bundle (`/etc/ssl/certs/ca-certificates.crt`
   or the distro's path, with any certificate authorities the guest added) plus the broker CA. A
   guest with no root bundle gets the host's roots instead. The exec leaves the file alone when it
   already holds that bundle. If it fails (an image with no `/bin/sh`), that exec runs without the
   broker's variables instead of with a CA nothing trusts, impd logs why, and the next exec tries
   again. An exec that [requires the broker](#requiring-the-broker) is refused instead.

### The host CA

impd uses one CA for the host. A CA per imp would isolate nothing, because impd would hold every CA
key. One CA also needs no lifecycle: a fork, a restore and a wake keep a CA they still trust. The
per-imp boundary is the terminator: each (imp, host) pair has its own server, and it serves only the
credential granted to that imp. The CA is `<data>/broker/ca/ca.pem`, with its key in `ca.key` (0600,
in a 0700 directory). Leaves last one year and are issued again 30 days before they end. Each leaf
has a SAN, `serverAuth` and the CA's key id, so strict verifiers such as Python 3.13 accept it.

### Requiring the broker

An exec without the broker's variables still keeps the credential out of the guest, but its command
then runs with no credential at all. A caller that must never start a command without the broker
sets `require: ['broker']` on the `start` message that opens an exec over the `/exec` WebSocket:
`impz exec --require broker`, the SDK's `openExec(name, argv, { require: ['broker'] })`, or
`require` on the MCP `imp_exec` tool. The SSH gateway takes no requirement.

impd checks it at each exec, after the CA bundle step and before the command starts, in the same
step that adds the variables. It refuses the exec with `PRECONDITION_FAILED`,
`data.reason: 'broker_not_ready'` and a `data.detail` that names the cause when:

- the imp has no grant, so impd sets no broker variables;
- the CA bundle step failed for this boot (the detail carries its error). A step that has not run
  for this boot yet runs first;
- the exec's own `env` sets a variable the broker sets, such as `HTTPS_PROXY` or `SSL_CERT_FILE`, or
  a placeholder variable of a granted kind, such as `GH_TOKEN` with a value of the caller's own;
- the variables lack `HTTPS_PROXY` for any other reason;
- it is an exec in the agent (`outer`), which never gets the broker's variables. The protocol
  refuses `require` with `outer` or a `tool` before that.

The command never starts in these cases. "This boot" means one boot id, which impd mints when the
imp runs under a new Firecracker process and drops when the imp stops, sleeps or halts, so a pid
that the kernel hands out again is still a new boot. After a wake, a snapshot restore or a
checkpoint restore, the next exec runs the bundle step again. impd holds the imp's lock from the
bundle step until the agent starts the command, so no restore, reboot or sleep can replace the guest
in between. Such an exec can wait behind a locked operation, such as a restore under way.

A `start` that names a session that already runs attaches to it, and one whose `resumeFrom` names an
exited run that the agent still holds attaches to that run. With `require: ['broker']`, the attach
passes only when that run of the session was itself started with `require: ['broker']`. impd records
each such run by its execution generation (one run of a session's process) in its database, so the
record holds across sleeps, wakes and impd restarts, and a cold boot or a session started again
without the requirement is a new run it does not cover. The refusal is `broker_not_ready` with the
detail `session <name> was started without the broker requirement`. A session on an agent from
before output offsets, which names no generation, and one an imp brought from another host, never
pass.

impd reads the agent's session list before it opens anything, so a refused attach almost never
reaches the agent, and the client attached to the session keeps it. One race remains. A plain exec
takes no imp lock, so it can start that session between impd's list and its open, and the refused
attach then takes the new session from the client that was viewing it. A start in the agent that
only creates a session, and fails if one runs, would close the race. impd does not use one.

The requirement proves only that impd set the broker's variables and the CA bundle for this boot
before it started the command. It does not prove that the process uses them: a command can unset
`HTTPS_PROXY`, or ignore it, and then it reaches the network without the broker, and without the
credential.

`system.info().features.execRequire` is `true` on an impd that checks requirements. An impd without
it drops `require` unread and runs the command, so the CLI and every SDK exec call check the feature
first. Without it they fail with `PRECONDITION_FAILED` and `data.reason: 'impd_outdated'` (upgrade
impd) without starting anything, where `broker_not_ready` means the broker is not ready on an impd
that checks. A client that sends the `start` itself must check the same.

## Where secrets are

- impd keeps each value in `<data>/secrets/<name>.<random>`, mode 0600 in a 0700 directory, written
  by a temp file and a rename ([value files](#value-files)). An older impd's file is `<name>`. The
  value is never in an imp's disk, snapshot or backup. The file of an oauth secret also holds its
  access token, and that of a GitHub App secret the outcome of its last mint. No file holds an
  installation token.
- The database holds each secret's name, kind, hosts and grants, an oauth secret's token URL and
  client ID, and a GitHub App secret's client ID, installation ID and permissions. It never holds a
  value.
- The API, the CLI output, the audit log, events, errors and the logs never show a secret's value, a
  JWT, or a token that impd minted or exchanged from it. A failed `impz secret add` logs the error
  but not the value.
- The guest and its snapshots hold the placeholder and the public CA bundle only.
- `impz audit` records the time, imp, secret, method, host, path without the query, status, bytes
  and duration. It never records a header or a body.

impd does not encrypt values at rest, because the key would sit on the same disk.

A WebSocket gets two rows in `impz audit`, both with status 101 and the same imp, secret, method,
host and path. The broker writes the first when the service accepts the connection, with no bytes
and the time the upgrade took, so the use of the credential is on record while the connection lasts.
It writes the second when the connection closes, with the message bytes each way and the time since
the first row, so the second row's time minus its duration gives the first row's time. A service
that refuses the upgrade gets one row with status 502.

The audit log also records each request the broker refuses: a CONNECT the egress policy or the
tunnel check turns away, a head that is not a CONNECT, a connection past the imp's cap, and a
request on a granted connection for another host, a WebSocket upgrade that is not a `GET`, a request
after a revoke, or one outside the grant's [filter](#narrow-a-grant). The broker refuses before it
adds any credential, so a refused row has no secret. `impz audit --kind refused` lists each with its
reason, such as `egress-policy`. A head without a host leaves the host empty.

The log keeps the newest 1000 rows of each kind per imp, sent and refused, so a guest's refusals
never push out the requests sent with its credentials. Across every imp, destroyed ones included, it
keeps the newest 100,000 rows. It records at most 20 refusals per imp in one second, because a
refusal costs the guest almost nothing.

## Limits

- Tools that ignore `HTTPS_PROXY` do not reach the broker. Node's own `fetch` follows it only with
  `NODE_USE_ENV_PROXY=1`, which the exec sets; an older Node ignores it.
- Tools with their own trust store work only through the variables above. A static binary with
  pinned roots, or a Java keystore, does not trust the broker CA.
- Only an exec started after the grant gets the variables. impd adds them when it starts an exec, so
  these processes run without the broker:

  | What                                               | How to get the variables                                                                                                                                                           |
  | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Services in `/etc/imp/services.d`                  | The agent starts them, not impd. Put the variables in the service's `env` (`impz service add --env`, [services](./services.md)); `impz exec box -- env` prints the values to copy. |
  | A session started before `impz grant`              | `impz attach` joins the process as it started. Start a new session, or exit the shell and open `impz console` again.                                                               |
  | An exec or SSH command started before `impz grant` | The same: start it again.                                                                                                                                                          |

- The terminator serves HTTP/1.1 only, so clients fall back from HTTP/2.
- A WebSocket to a granted host is two connections: the guest's to the terminator, and the
  terminator's own to the service, which carries the credential. The broker relays each message
  unchanged, but frames, pings and compression belong to each connection. Of the service's `101`
  answer, the guest gets only the subprotocol the service picked; cookies and other headers stay
  with the broker. A service that refuses the upgrade gets the guest a `502`, not the service's own
  status. Revoking the grant closes its open WebSockets with code 1008.
- A host takes exact names: no wildcards, and no IP addresses.
