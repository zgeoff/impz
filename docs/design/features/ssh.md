# SSH into an imp

What does an SSH login hold, and what does each thing opened over it have to ask for again?

`ssh web@host` logs in to the imp `web`, and wakes it. The user name is an imp's ID, its name or
`project/name`. A login gives a shell, commands, `scp` and `sftp`, forwards in both directions, and
the caller's SSH agent inside the guest. The image needs no SSH server.

## Logging in

The answer to the client comes before the wake, so a slow wake doesn't look like a failed login.

```ts
export interface SshNeeds {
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
  const caller = await needs.access.findKeyCaller(publicKey);
  const ref = parseImpRef(user);

  if (isRefused(caller) || ref === null) {
    return null;
  }

  // the same step for a name that exists and one that doesn't
  if (typeof ref !== 'string' && !needs.access.couldReach(caller, ref)) {
    return null;
  }

  const imp = await needs.imps.readImp(ref);

  if (imp === null || imp.claim?.isHidden === true) {
    return null;
  }

  if (needs.access.decideImp(caller, imp, { scope: 'exec' }) !== null) {
    return null; // before openGuest, so a refused login wakes nothing and counts nothing
  }

  const by = needs.access.checkImp(caller, { scope: 'exec' });

  // one use for as long as the client is connected, also when it opens no channel
  const guest = needs.imps.openGuest({ id: imp.id, by }, { countAs: 'ssh', mode: 'wake' });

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
  const guest = await needs.imps.openGuest(
    { id: login.impID, by: login.by },
    { countAs: null, mode: 'wake' },
  );

  if (isRefused(guest)) {
    return null; // the program runs without the socket, and prints one line that says so
  }

  try {
    return known?.vmID === guest.vmID
      ? known
      : { vmID: guest.vmID, listener: await needs.listenInGuest(guest.dial, 'agent-socket') };
  } catch {
    return null;
  } finally {
    guest.end();
  }
};
```

A client of a listener is accepted only while `guest.vmID` is still the VM that the listener was
made in. The caller's key never enters the guest. A login has at most 16 agent channels, and a
client past them is closed at once, so `ssh-add` fails fast.

## What it keeps

Nothing is stored in a table. On disk it has the host's SSH key, made once and readable by impd
alone, so clients see the same host after a restart. In memory it has the logins and what they
opened.

`open` starts the listener, when `settings.port` isn't null. When it can't start, `open` logs the
port or the key file and returns, and impd runs on without SSH. `listWarnings` then gives `SSH_OFF`
with the same reason, until a restart opens it. The closing that `open` returns ends every
connection before any imp sleeps, so no client hangs.

Bound keys are added and removed through `tokens.*`, which the
[access service](../services/access.md) serves. `uses.ssh` on the imp shows that a login keeps it
awake.

## Constraints

- An unknown user, an unknown key, a bad signature, a hidden imp and a key without rights get the
  same answer.
- A key that is only offered, with no signature yet, never sets who logs in.
- At most 32 connections wait to log in, for 30 seconds and 6 tries. One more is closed at once.
- impd sends each client a keepalive every 15 seconds and drops it after three misses. Without that,
  a vanished client would keep its imp awake for good.
- Removing the token or its key ends the connection, and all it opened. Removing a line from
  `authorized_keys` stops only the next login.
- `-L` reaches the guest's loopback and its sockets, and never `/run/imp`. `-R` listens on the
  guest's loopback, whatever address the client names.
- A forward has at most 64 connections at once.
- Each program writes an audit row, `ssh`, with the caller and the imp's ID. A refused one does too.
- Of the client's environment variables, only `LANG` and `LC_*` reach the program.
- A stream that ends with no exit code is reported as a hangup.

## What can arrive in the middle

| Event                     | During the login                                     | During a connection                                                                 |
| ------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| impd is killed            | the client is cut off                                | the same, and its programs get a hangup; nothing resumes                            |
| the client leaves         | a wake that began goes on, and the use ends after it | its programs end, also with output unread                                           |
| a stop somebody asked for | the first channel says so and exits with 255         | programs and forwards end; the connection stays, and the next channel wakes the imp |
| the imp is claimed        | the claim's refusal, exit 255                        | the same for the next channel                                                       |
| the imp is destroyed      | the same with `NOT_FOUND`                            | the next channel gets `NOT_FOUND`, never a namesake                                 |
| the VM boots again        | nothing                                              | listeners are gone; the agent's socket is made again for the next program           |

## Today's behaviour

| Behaviour                                  | Here                         | Test                                                                       |
| ------------------------------------------ | ---------------------------- | -------------------------------------------------------------------------- |
| a refused login wakes nothing              | kept                         | "it never wakes the imp for a refused login"                               |
| a login with no channel wakes the imp once | kept                         | "it wakes the imp once for a login that opens no channel"                  |
| a moving imp answers on the channel        | kept                         | "it answers a channel to a moving imp with MOVING and exit status 255"     |
| a vanished client is dropped               | kept                         | "it drops a logged-in client that stops answering keepalives"              |
| the agent's socket comes back after a wake | kept                         | "it gives a session in a new VM, after a wake, a new agent socket at once" |
| impd runs on when SSH can't start          | kept, and now with a warning | the builder writes "it runs on without SSH when its port is taken"         |

## Builder decides

- how `ssh2`'s events are turned into these calls, and the wording of errors on a terminal
- where the host key is made. The library sometimes makes one that it can't read back, so read each
  new key and make another when that fails, before you store it

## Done when

- [ ] "it gives one answer to every login that fails"
- [ ] "it wakes nothing for a refused login"
- [ ] "it lets the use go when the client leaves during the wake"
- [ ] "it opens no channel once the key was removed"
- [ ] "it wakes the imp again for a program after a forced sleep"
- [ ] "it makes the agent's socket again in a new VM"
- [ ] "it closes every connection before an imp sleeps"
- [ ] "it accepts no client of a listener from an earlier VM"
- [ ] "it writes an audit row for each program, a refused one too"
- [ ] "it runs on without SSH when its port is taken", and warns
- [ ] "it opens no port when SSH is off"
