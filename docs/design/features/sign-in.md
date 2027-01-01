# Signing in

How does a person or a machine without an imp token prove who it is? This feature owns three kinds
of credential: a browser session for the dashboard, an OAuth grant that the owner approves with a
passkey, and a service client from the operator's files. Each is one more way in for
[access](../services/access.md), which decides what the caller may do. It never holds or changes an
imp.

## Plugging in

```ts
// features/sign-in
export interface SignInDeps extends Pick<Access, 'addWayIn' | 'endCredential' | 'tokens'> {
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly library: SignInLibrary; // adapter, opened before any part is made
  readonly sessionKey: string; // derived from the root token
  readonly serviceClients: ServiceClients; // the operator's file, read once
  readonly issuer: HostIdentity['issuer'];
  readonly nowMs: () => number;
  readonly log: Log;
}

// The adapter over the OAuth server library. Nothing else imports the library.
export interface SignInLibrary {
  readonly admin: OAuthAdmin; // the library's own calls on clients, grants and passkeys, as today

  // null when IMP_MCP_PUBLIC_URL isn't set: then only the admin calls work
  readonly server: {
    readonly answer: (request: Request) => Promise<Response | null>; // its own pages and routes
    readonly verify: (bearer: string) => Promise<Verified | null>; // null: not a live one
  } | null;

  // registered once, while the feature is made; called when a grant ends
  readonly onRevoked: (listener: (grantID: string) => void) => void;

  // the grant's own row, read in this transaction; null once it is gone
  readonly readGrant: (trx: Trx, grantID: string) => Promise<GrantRow | null>;
  readonly removeExpired: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface GrantRow {
  readonly approvedBy: string; // 'passkey', or 'token:<ID>' for an older grant
}

export type Verified =
  | {
      readonly kind: 'grant';
      readonly grantID: string;
      readonly scope: Scope | null;
      readonly imps: readonly string[] | null; // patterns
      readonly expiresAtMs: number;
    }
  | { readonly kind: 'service'; readonly client: string };

// which imps each service client may reach, by the client's name in the token file
export type ServiceClients = Readonly<
  Record<string, { readonly scope: Scope; readonly imps: readonly string[] }>
>;
```

The adapter gets the library's own tables, and is the only code that can unwrap the answer:

```ts
// in create-parts, before any part is made
const tables = core.openLibraryTables({
  feature: 'sign-in',
  tables: [
    'user', // one row is one grant
    'session',
    'account',
    'verification',
    'oauthClient',
    'oauthRefreshToken',
    'oauthAccessToken',
    'oauthConsent',
    'oauth_passkeys',
    'oauth_enrollment_tokens',
    // …the library's others
  ],
});
```

- The library makes and changes its own tables when it opens. The feature's folder keeps the
  migrations that impd wrote for them, and one for its own table of ended sessions.
- No table of the library names an imp. A grant's limits are patterns on imp names, so a removed imp
  leaves nothing here.
- impd keeps these tables in a backup's copy of the database, so clients stay signed in on a host
  that starts on that copy. `backups.restore` reads no table of the library, so on a new host each
  client that signed in through the browser does so again. An API token comes back with the
  [backup](./backups.md).

## A dashboard session

```ts
const dashboard: WayIn = {
  kinds: ['dashboard'],
  on: ['api'],

  findPrincipal: async (request) => {
    // an imp's page on another port of this host counts as the same site, so the origin decides
    if (!request.takesCookies || !request.isSameOrigin) {
      return null;
    }

    // each one: an imp's page can plant a cookie that the browser sends first
    for (const value of request.sessionCookies) {
      const session = readSession(value, deps.sessionKey, deps.nowMs());
      const token = session === null ? null : deps.tokens.findByID(session.tokenID);

      if (session !== null && token !== null && !endedSessions.has(session.id)) {
        return {
          ...token,
          kind: 'dashboard',
          expiresAtMs: session.expiresAtMs,
          endedBy: [...token.endedBy, session.id],

          // access reads the token's rights again itself, in the transaction of a write
          ownCredential: {
            id: session.id,
            readLive: async () => !endedSessions.has(session.id),
          },
        };
      }
    }

    return null;
  },
};
```

- `auth.login` takes any token's secret and answers with a cookie for 30 days. The cookie holds the
  token's ID, the expiry and a signature. impd stores no live session, so each one survives a
  restart.
- `auth.logout` stores the end, clears the cookie and calls `endCredential(session.id)`. That ends
  what this session opened, on every tab, and nothing that anyone else opened. `session.id` is a
  hash of the cookie.
- An ended session stays ended, after a restart too, whoever still has a copy of the cookie.
- Removing the token ends its sessions. A new root token ends all of them.
- Both calls are `POST` only and same-origin only.
- Over HTTPS the cookie is `__Host-imp_session`, which no other host can set. `x-forwarded-proto`
  can add `Secure` and never takes it away.
- `takesCookies` is true for `/rpc` and the upload of a build. `/mcp`, `/exec` and `/tunnel` ignore
  a session. A browser opens `/exec` with a [ticket](./commands.md), and can't open the other two.
- [The wake proxy](../services/wake-proxy.md) takes the cookie out of each request before it reaches
  an imp.

### Sessions that were ended

```ts
interface SignInTables {
  readonly own: {
    readonly ended_sessions: { readonly id: string; readonly expiresAtMs: number };
  };
  readonly perImp: Record<never, never>;
}

const logOut = async (session: { readonly id: string; readonly expiresAtMs: number }) => {
  const stored = await deps.transact(async (trx) => {
    await tables.put(trx, 'ended_sessions', { id: session.id, expiresAtMs: session.expiresAtMs });

    return null;
  });

  endedSessions.add(session.id); // read from the table in beforeImps
  deps.endCredential(session.id);

  return stored;
};
```

- The logout answers after the commit. When the commit fails, the call fails and the cookie stays.
- A row goes when its session would have expired. The hourly loop removes it.
- The table is in a backup's copy of the database, so a restored host keeps them ended.

## OAuth grants and service clients

They work on the [public listener](../core/public-api.md#what-a-part-gives-the-server) alone: these
ways in say `on: ['public']`, and access asks no other one there. This feature declares the sign-in
pages as routes on that listener, and `server.answer` serves them.

1. A client that an operator added sends the owner's browser to the consent page.
2. The owner types which imps the client may reach, up to 32 patterns or `*`, and approves with a
   passkey.
3. The client gets its tokens. Each call presents one, and `verify` maps it to a grant.
4. The way in turns the grant into a `Principal`. A grant with no scope or no limits gives no
   caller.

- An OAuth caller can give no secret to an imp, so its `grantable` list is empty.
- A service client is a fixed token with an entry that says which imps it may reach. A token whose
  client has no entry gives no caller. To change or end one, edit the files and restart impd.
- **Both files or neither,** `IMP_MCP_SERVICE_CLIENTS_FILE` and `IMP_MCP_SERVICE_TOKEN_FILE`. A
  missing or unreadable one ends the start, with its path.
- **An older grant was approved by an imp token.** It has at most the rights that the token has now,
  and the token's `grantable` list. A fork and a move refuse a caller with such a list, and so they
  refuse this grant. Its `endedBy` names the token too, so it gives no access from the moment the
  token goes. `auth.grant.list` leaves it out, and the hourly loop removes its row.

### A grant that ends while a call waits

Access asks the `readLive` of the caller's `ownCredential` in the transaction of a write. For an
OAuth grant it reads the library's row there:

```ts
const buildOwnCredential = (grantID: string): Principal['ownCredential'] => ({
  id: grantID, // the principal's endedBy names it too
  readLive: async (trx) => {
    const grant = await deps.library.readGrant(trx, grantID);

    // an older grant also needs the token that approved it, with the grant's scope and imps
    return grant !== null && isStillCovered(grant, findApprover(grant));
  },
});

deps.library.onRevoked(deps.endCredential); // closes what the grant has open
```

- The row decides, and the callback only closes streams. So a write is refused even when the library
  doesn't report that the grant ended.
- `readGrant` is the one read of the library that runs in impd's transaction. The adapter reads the
  row itself, because the library's own reads wait for the transaction to end, and would hang it.
- A service client's rights come from the operator's file, so its principal has no `ownCredential`.
- An admin call checks `call.by` in a transaction of its own, right before the library's write. The
  write can't be in that transaction, so a caller whose token is removed between the two still gets
  that one change. Its next call is refused.

## Procedures

All but the first two need `manage` on the host, and work with no public address set.

| Procedure                                     | Answers                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `auth.login`, `auth.logout`                   | a cookie, or `UNAUTHORIZED` for a token that is unknown. `FORBIDDEN` for another origin    |
| `auth.client.list`, `add`, `update`, `remove` | a client. `CONFLICT` with the client IDs when a name matches two. `remove` ends its grants |
| `auth.grant.list`, `remove`                   | who approved it, its scope and its last use                                                |
| `auth.passkey.list`, `remove`, `reset`        | `NOT_FOUND` for an unknown passkey, which the library doesn't report                       |
| `auth.passkey.enroll`                         | a token to use once, and the page's address, `null` with no public address                 |

The first two have the access rule `none`, so the server hands them an
[`OpenCall`](../../../services/daemon/src/api/types.ts): the origin and the cookies of the request,
and a way to set a cookie on the answer.

## Start, background work and stop

- The [composition root](../core/start-and-stop.md#start) opens the library and reads the two
  service files after impd's migrations and before `createParts`, and passes them in. So a bad file
  or address ends the start before any imp is touched.
- `beforeImps` reads the ended sessions into memory. The ways in are added while the feature is
  made.
- One loop runs each hour, also with no public address. It calls `removeExpired`, removes ended
  sessions that have expired, and ends each older grant whose token is gone. A failed pass is
  logged, and access doesn't depend on it.
- The feature's `open` starts nothing. It returns the call that closes the library. The API server
  stands last in the list, so its listeners close first, and the library closes before the database
  does.

## What can arrive in the middle

| Event                                                         | What happens                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------- |
| impd is killed during a sign-in                               | the owner starts again, and the hourly loop removes the rest              |
| impd is killed between a token's removal and its older grants | the grants give no access, and the next hourly pass removes them          |
| a grant is ended during a call                                | `ended` aborts the call and closes its streams                            |
| a grant is ended while a call opens                           | access keeps the ID, so the call ends at once                             |
| the token of a session loses rights                           | the next call, and a write that waits, has the rights that are left       |
| the last passkey is lost                                      | an operator calls `auth.passkey.reset` and `enroll`; grants go on working |

## Today's behaviour

| Behaviour                                                                | Here                              | Held by                                                                                       |
| ------------------------------------------------------------------------ | --------------------------------- | --------------------------------------------------------------------------------------------- |
| a real session is found behind a planted cookie                          | kept                              | `#authenticate finds the real session behind a bad one an imp planted first`                  |
| a session from another port is refused                                   | kept                              | `#authenticate refuses a session from another port of the same host`                          |
| a revoke stands though an open transaction rolls back                    | kept                              | `it keeps a revoke made while an impd transaction is open, after that transaction rolls back` |
| an older grant ends with its token                                       | kept; its row goes within an hour | `it ends a grant an imp token approved once the token is removed`                             |
| a write is refused when its grant's row is gone, though no callback came | kept                              | `it refuses a waiting write whose grant's row goes with no callback`                          |
| the admin calls work with no public route                                | kept                              | `it opens the admin calls alone when impd serves no public route`                             |

## Builder decides

- how the library's errors map to impd's codes
- the hash that names a session
- how the adapter shows the consent page, and its words

## Designer's calls and assumptions

- A logout ends one session, and not the work of people who didn't log out.
- The library tells `onRevoked` of each way that it ends a grant, a removed client included, before
  that call answers.
- An ended session is one row until its expiry. Storing every live session would cost a row for each
  sign-in and a read for each call.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] `it ends only what the logged-out session opened` in `features/sign-in/create-sign-in.test.ts`
- [x] `it refuses a copy of the cookie after a logout, and after a restart` in
      `features/sign-in/create-sign-in.test.ts`
- [x] `it stays ended when impd is killed after the logout's commit` in
      `features/sign-in/create-sign-in.test.ts`
- [x] A write whose grant ended while the call waited for the imp is refused:
      `it refuses a write whose grant ended while the call waited for the imp` in
      `api/public-listener.test.ts`
- [x] A waiting write is refused when its grant's row goes with no callback:
      `it refuses a waiting write whose grant's row goes with no callback` in
      `api/public-listener.test.ts`
- [x] An older grant gives no more than its token has now:
      `it ends a grant whose approving token no longer holds its scope, and refuses the token` in
      `features/sign-in/oauth/create-impd-mcp-auth.test.ts` and
      `#pickGrantCheck revokes a grant approved by %s` in
      `features/sign-in/oauth/pick-grant-check.test.ts`
- [x] A grant goes with the token that approved it, well within the hour:
      `it ends a grant an imp token approved once the token is removed` in
      `features/sign-in/oauth/create-impd-mcp-auth.test.ts`
- [x] `it ends the grants of a removed client before the call answers` in
      `features/sign-in/oauth/create-auth-procedures.test.ts`
- [x] A start with one of the two service files is refused:
      `#parsePublicMcpConfig refuses %s without %s` in
      `features/sign-in/oauth/public-mcp-config.test.ts`
- [x] `it closes the library after the public listener and before the database` in
      `impd/stop-impd.test.ts`
- [x] A bad service file ends the start before any imp is touched:
      `it refuses a bad service file before it touches an imp, and names the variable` in
      `impd/create-impd.test.ts`
- [x] `it keeps a client signed in when impd starts on a backup's copy of the database` in
      `features/sign-in/oauth/create-auth-procedures.test.ts`
- ~~`it keeps a client signed in after a backup is restored`~~ Struck, because sign-in has no
  `hostPart`, so `backups.restore` brings back nothing of it. On the host that made the backup, a
  restore leaves the sign-ins as they are. On a new host each client that signed in through the
  browser does so again, which its user sees at once. The line above holds the case that keeps them,
  a host that starts on the backup's copy
