# Finishing the SSH migration

Use the [SSH feature design](../../../services/daemon/src/features/ssh/DESIGN.md) for current
behaviour. This page specifies the shared service interfaces and the parity checks for step 17.14.

## Logging in

The answer to the client comes before the wake, so a slow wake doesn't look like a failed login.

```ts
export interface SshDeps {
  // also finds an imp that its claim hides
  readonly readImp: (ref: ImpRef) => Promise<Imp | null>;

  // runs a check on the imp as it is stored now
  readonly checkStoredImp: (id: ImpID, by: Check) => Promise<Refused | null>;
  readonly access: Pick<
    Access,
    'readKeyCaller' | 'couldReach' | 'decideImp' | 'checkImp' | 'recordCall'
  >;

  readonly openGuest: (caller: Caller, ask: Ask, use: GuestUse) => Promise<AwakeGuest | Refused>;

  // a program over SSH is a program like any other, and takes the caller first
  readonly openProgram: Programs['openProgram'];

  // each opens the guest and dials in one call, and holds the use until its stream closes
  readonly openDial: (
    caller: Caller,
    ask: Ask,
    target: GuestTarget,
  ) => Promise<GuestStream | Refused>;
  readonly openListener: (
    caller: Caller,
    ask: Ask,
    where: ListenSpec,
  ) => Promise<GuestListener | Refused>;
  readonly openAccept: (
    caller: Caller,
    ask: Ask,
    client: GuestClient,
  ) => Promise<GuestStream | Refused>;

  // the host's key, which the first start makes
  readonly loadHostKey: (dataDir: string) => HostKey;
  readonly settings: SshSettings;
  readonly nowMs: () => number;
  readonly log: Log;
}

interface GuestUse {
  // null keeps no imp awake
  readonly countAs: 'ssh' | null;
}

interface AwakeGuest {
  // the VM that a listener belongs to
  readonly vmID: string | null;
}

interface Login {
  readonly caller: Caller;
  readonly imp: Pick<Imp, 'id' | 'name' | 'project'>;
}
```

Each open takes the caller beside the `Ask`, because a refusal for lack of RAM names other imps, and
a caller reads only the names that it may see.

The feature uses `ssh2` itself, with no port in front. A port would repeat the library's events one
for one, and the tests run a real client against the real server.

```ts
// null for every reason alike, so nobody can probe for names
const logIn = async (user: string, publicKey: Buffer): Promise<Login | null> => {
  const key = deps.access.readKeyCaller(publicKey);
  const ref = parseImpRef(user);

  // without a signature this is the client's question, and only its signed request goes on
  if (key === null || ref === null || !hasGoodSignature(key)) {
    return null;
  }

  const caller = key.caller;

  // the same step for a name that exists and one that doesn't
  if (typeof ref !== 'string' && !deps.access.couldReach(caller, ref)) {
    return null;
  }

  const imp = await deps.readImp(ref);

  if (imp === null || imp.claim?.isHidden === true) {
    return null;
  }

  if (deps.access.decideImp(caller, imp, { scope: 'exec' }) !== null) {
    return null; // before openGuest, so a refused login wakes nothing and counts nothing
  }

  return { caller, imp };
};

// once the client has its answer: one use for as long as it is connected, also with no channel
const wakeForLogin = (login: Login): Promise<AwakeGuest | Refused> => {
  const by = deps.access.checkImp(login.caller, { scope: 'exec' });
  const ask = { id: login.imp.id, by, signal: connectionEnded };

  return deps.openGuest(login.caller, ask, { countAs: 'ssh' });
};
```

`connectionEnded` aborts when the client leaves or its credential ends. The use ends then, also when
the client left during the wake.

It declares `open` and `listWarnings`. It has no procedure, table, hook, loop or stored work.

When the wake fails, each program that waits for it prints the refusal, such as `MOVING`, and exits
with 255. When its caller no longer sees the imp, the program prints `NOT_FOUND` instead. A forward
that waits is refused, and impd logs the reason. A later channel wakes the imp again.

## Opening something over a login

Each channel asks the core again, with the login's check. So a caller who lost the rights opens
nothing more, and a program started after a forced sleep wakes the imp again.

| Channel                             | Call                                      | Counts as | Wakes |
| ----------------------------------- | ----------------------------------------- | --------- | ----- |
| a shell, a command, `sftp`          | `openProgram`                             | `exec`    | yes   |
| `-L`, a port or socket in the guest | `openDial`                                | `ssh`     | yes   |
| `-R`, a listener in the guest       | `openListener`                            | nothing   | yes   |
| a client of that listener           | `openAccept`                              | `ssh`     | no    |
| `-A`, the caller's agent            | `openListener`, for a socket of the agent | nothing   | yes   |
| a client of the agent's socket      | `openAccept`                              | `ssh`     | no    |

A shell has `kind: 'program'` and a terminal. `sftp` has a kind of its own, which starts the file
server of the system drive. Each has `needsSetUp: false`. SSH has no named sessions.

The core answers for a parked or a claimed imp before it runs the check of an open, and that answer
would reveal an imp that the login no longer sees. So the feature runs `checkStoredImp` before each
open.

Each ask passes the signal `connectionEnded`. A forward ends its use when its stream closes, or when
the dial fails. A target outside the guest's own loopback and sockets is `FORBIDDEN` before the
guest is opened.

## Hard case: the agent's socket after a forced sleep

With `-A` the guest has a socket that leads to the agent on the caller's machine. The listener dies
with its VM, and impd may hear of that late. So before each program the feature compares the running
VM with the VM that the socket was made in.

```ts
interface AgentSocket {
  readonly vmID: string | null;

  // its "path" goes to each program as SSH_AUTH_SOCK
  readonly listener: GuestListener;
}

const ensureAgentSocket = async (
  login: Login,
  known: AgentSocket | null,
): Promise<AgentSocket | null> => {
  const by = deps.access.checkImp(login.caller, { scope: 'exec' });
  const ask = { id: login.imp.id, by, signal: connectionEnded };
  const guest = await deps.openGuest(login.caller, ask, { countAs: null });

  if (isRefused(guest)) {
    return null; // the program runs without the socket, and prints one line that says so
  }

  if (known?.vmID === guest.vmID) {
    return known;
  }

  const listener = await deps.openListener(login.caller, ask, { network: 'ssh-agent' });

  return isRefused(listener) ? null : { vmID: guest.vmID, listener };
};
```

A client of a listener is accepted only while `guest.vmID` is still the VM that the listener was
made in.

## What it keeps

Use the
[SSH startup and shutdown rules](../../../services/daemon/src/features/ssh/DESIGN.md#startup-and-shutdown)
when changing the shared startup or health bindings. The [access service](../services/access.md)
continues to own the bound keys in `tokens.*`. In the redesigned imp view, `uses.ssh` shows that an
SSH login keeps the imp awake.

## Constraints

- Preserve the feature's login and channel rules when the shared service interfaces replace the
  gateway's adapters.
- Give a bad login signature the common login refusal.
- Allow only `LANG` and `LC_*` from the client. Refuse environment requests outside that allowlist.
- Report `HUP` when a guest stream closes without an exit event and the SSH client is still
  connected.
- Keep the login's imp ID and the original VM for each guest listener across waits and lookups.

## What can arrive in the middle

| Event                     | During the login                                     | During a connection                                                                 |
| ------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| impd is killed            | the client is cut off                                | the same, and its programs get a hangup; nothing resumes                            |
| the client leaves         | a wake that began goes on, and the use ends after it | its programs end, also with output unread                                           |
| a stop somebody asked for | the first channel says so and exits with 255         | programs and forwards end; the connection stays, and the next channel wakes the imp |
| the imp is claimed        | the claim's refusal, exit 255                        | the same for the next channel                                                       |
| the imp is destroyed      | the same with `NOT_FOUND`                            | the next channel gets `NOT_FOUND`, never a namesake                                 |
| the VM boots again        | nothing                                              | listeners are gone; the agent's socket is made again for the next program           |

## Migration checks

| Behaviour                                  | Here             | Test                                                                       |
| ------------------------------------------ | ---------------- | -------------------------------------------------------------------------- |
| a refused login wakes nothing              | kept             | "it never wakes the imp for a refused login"                               |
| a login with no channel wakes the imp once | kept             | "it wakes the imp once for a login that opens no channel"                  |
| a moving imp answers on the channel        | kept             | "it answers a channel to a moving imp with MOVING and exit status 255"     |
| a vanished client is dropped               | kept             | "it drops a logged-in client that stops answering keepalives"              |
| the agent's socket comes back after a wake | kept             | "it gives a session in a new VM, after a wake, a new agent socket at once" |
| impd runs on when SSH can't start          | keep the warning | "it runs on without SSH when its port is taken and reports why"            |

## Builder decides

- how `ssh2`'s events are turned into these calls, and the wording of errors on a terminal
- where the host key is made. The library sometimes makes one that it can't read back, so read each
  new key and make another when that fails, before you store it

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] A login to a hidden or absent imp, with an unlisted key, with a bad signature or with a
      password is refused in one way:
      `it gives a signed login to a hidden imp the same refusal as an absent imp`,
      `it refuses a key that authorized_keys does not list`,
      `it refuses a listed key whose signature does not verify` and `it refuses a password login` in
      `features/ssh/ssh-gateway.test.ts`
- [x] A refused login wakes nothing: `it never wakes the imp for a refused login` in
      `features/ssh/ssh-gateway.test.ts`
- [x] The use ends when the client leaves during the wake:
      `it releases the login use if the client leaves before the wake finishes` in
      `features/ssh/handle-session.test.ts`
- [x] No channel opens once the key was removed, because the connection ends:
      `it ends a live ssh connection when its bound key is removed` and
      `it ends at once a login whose key was removed as it logged in` in
      `features/ssh/ssh-gateway.test.ts`
- [x] A program after a forced sleep wakes the imp again:
      `it wakes the imp for a new program on the same login after a forced sleep` in
      `features/ssh/handle-session.test.ts`
- [x] The agent's socket is made again in a new VM:
      `it gives a session in a new VM, after a wake, a new agent socket at once` in
      `features/ssh/ssh-gateway.test.ts` and
      `it replaces the forwarded agent socket on the same ssh connection after sleep` in
      `features/ssh/agent-forwarding.test.ts`
- [x] Every connection closes before a shutdown puts its imp to sleep:
      `it closes SSH connections before shutdown sleeps their imps` in
      `features/ssh/handle-session.test.ts`
- ~~"it closes every connection before an imp sleeps"~~ Struck, because a forced sleep ends the
  programs and forwards but keeps the connection. A program started after it
  [wakes the imp again](#opening-something-over-a-login).
- [x] "it accepts no client of a listener from an earlier VM":
      `#openAccept refuses a client of a listener from before a sleep and a wake, and asks nothing of the new VM`
      in `impd/create-ssh-deps.test.ts` and
      `it finds no listener of an old VM whose ID the replacement VM gives again` in
      `core/uses/create-guest-listeners.test.ts`
- [x] Each program writes an audit row, a refused one too:
      `it audits a command an ssh login opens as the key that logged in` and
      `it audits each SSH program refused by a moving imp during the login wake` in
      `features/ssh/handle-session.test.ts`
- [x] impd runs on without SSH when its port is taken, and warns:
      `it runs on without SSH when its port is taken and reports why` in `impd/create-impd.test.ts`
- [x] No port opens when SSH is off: `it starts no gateway when IMP_SSH_PORT turns it off` in
      `features/ssh/create-ssh.test.ts`
