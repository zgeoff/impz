# Finishing the SSH migration

Use the [SSH feature design](../../../services/daemon/src/features/ssh/DESIGN.md) for current
behaviour. This page specifies the shared service interfaces and the parity checks for step 17.14.

## Logging in

The answer to the client comes before the wake, so a slow wake doesn't look like a failed login.

```ts
export interface SshDeps {
  readonly imps: Pick<Imps, 'openGuest' | 'readImp'>;
  readonly access: Pick<
    Access,
    'findKeyCaller' | 'couldReach' | 'decideImp' | 'checkImp' | 'recordCall'
  >;

  // a program over SSH is a program like any other
  readonly openProgram: Programs['openProgram'];

  // the guest agent's protocol, from the drivers; 10 s to answer, then it throws
  readonly dialInGuest: (dial: Guest['dial'], target: GuestTarget) => Promise<Connection>;
  readonly listenInGuest: (
    dial: Guest['dial'],
    where: ListenTarget | 'agent-socket',
  ) => Promise<GuestListener>;
  readonly acceptFromGuest: (
    dial: Guest['dial'],
    listenerID: string,
    client: number,
  ) => Promise<Connection>;

  // the SSH protocol, from its adapter: opens the port, and speaks to each client
  readonly listen: (at: SshListen, handlers: SshHandlers) => Promise<() => Promise<void>>;
  readonly settings: SshSettings;
  readonly nowMs: () => number;
  readonly log: Log;
}

export interface SshSettings {
  // null: SSH is off
  readonly port: number | null;

  // holds the host's key, made on the first start
  readonly keyFolder: string;
}

export type GuestTarget =
  | { readonly host: string; readonly port: number }
  | { readonly socket: string };

interface Login {
  readonly caller: Caller;
  readonly impID: ImpID;
  readonly by: Check;
  readonly guest: Promise<OpenGuest | Refused>;
}
```

```ts
// null for every reason alike, so nobody can probe for names
const logIn = async (user: string, publicKey: string): Promise<Login | null> => {
  const caller = await deps.access.findKeyCaller(publicKey);
  const ref = parseImpRef(user);

  if (isRefused(caller) || ref === null) {
    return null;
  }

  // the same step for a name that exists and one that doesn't
  if (typeof ref !== 'string' && !deps.access.couldReach(caller, ref)) {
    return null;
  }

  const imp = await deps.imps.readImp(ref);

  if (imp === null || imp.claim?.isHidden === true) {
    return null;
  }

  if (deps.access.decideImp(caller, imp, { scope: 'exec' }) !== null) {
    return null; // before openGuest, so a refused login wakes nothing and counts nothing
  }

  const by = deps.access.checkImp(caller, { scope: 'exec' });

  // one use for as long as the client is connected, also when it opens no channel
  const guest = deps.imps.openGuest({ id: imp.id, by }, { countAs: 'ssh', mode: 'wake' });

  return { caller, impID: imp.id, by, guest };
};

const leave = async (login: Login) => {
  const guest = await login.guest.catch(() => null);

  if (guest !== null && !isRefused(guest)) {
    guest.end(); // also when the client left during the wake
  }
};
```

It declares `open` and `listWarnings`. It has no procedure, table, hook, loop or stored work.

When the wake fails, the first channel prints the refusal, such as `MOVING`, and exits with 255.

## Opening something over a login

Each channel asks the core again, with the login's check. So a caller who lost the rights opens
nothing more, and a program started after a forced sleep wakes the imp again.

| Channel                             | Call                                          | Counts as | Wakes |
| ----------------------------------- | --------------------------------------------- | --------- | ----- |
| a shell, a command, `sftp`          | `openProgram`                                 | `exec`    | yes   |
| `-L`, a port or socket in the guest | `openGuest`, then `dialInGuest`               | `ssh`     | yes   |
| `-R`, a listener in the guest       | `openGuest` with `countAs: null`, then listen | nothing   | yes   |
| a client of that listener           | `openGuest` with `mode: 'wait'`, then accept  | `ssh`     | no    |
| `-A`, the caller's agent            | a listener in the guest, as for `-R`          | nothing   | yes   |
| a client of the agent's socket      | `openGuest` with `mode: 'wait'`, then accept  | `ssh`     | no    |

A shell has `kind: 'program'` and a terminal, and `needsSetUp: false`. SSH has no named sessions.

Each call passes `signal: login.caller.ended`. A forward ends its use when its stream closes, or
when the dial fails. A target outside the guest's own loopback and sockets is `FORBIDDEN` before the
guest is opened.

## Hard case: the agent's socket after a forced sleep

With `-A` the guest has a socket that leads to the agent on the caller's machine. The listener dies
with its VM, and impd may hear of that late. So before each program the feature compares the running
VM with the VM that the socket was made in.

```ts
interface AgentSocket {
  readonly vmID: string;

  // its "path" goes to each program as SSH_AUTH_SOCK
  readonly listener: GuestListener;
}

const ensureAgentSocket = async (
  login: Login,
  known: AgentSocket | null,
): Promise<AgentSocket | null> => {
  const guest = await deps.imps.openGuest(
    { id: login.impID, by: login.by },
    { countAs: null, mode: 'wake' },
  );

  if (isRefused(guest)) {
    return null; // the program runs without the socket, and prints one line that says so
  }

  try {
    return known?.vmID === guest.vmID
      ? known
      : { vmID: guest.vmID, listener: await deps.listenInGuest(guest.dial, 'agent-socket') };
  } catch {
    return null;
  } finally {
    guest.end();
  }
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
- [ ] "it closes every connection before an imp sleeps"
- [ ] "it accepts no client of a listener from an earlier VM"
- [x] Each program writes an audit row, a refused one too:
      `it audits a command an ssh login opens as the key that logged in` in
      `features/ssh/wire-ssh.test.ts` and
      `it audits each SSH program refused by a moving imp during the login wake` in
      `features/ssh/handle-session.test.ts`
- [x] impd runs on without SSH when its port is taken, and warns:
      `it runs on without SSH when its port is taken and reports why` in `impd/create-impd.test.ts`
- [x] No port opens when SSH is off: `it starts no gateway when IMP_SSH_PORT turns it off` in
      `features/ssh/wire-ssh.test.ts`
