# SSH into an imp

What does an SSH login hold, and what does each thing opened over it have to ask for again?

`ssh web@host` logs in to the imp `web`, and wakes it. The user name is an imp's ID, its name or
`project/name`. A login gives a shell, commands, `scp` and `sftp`, forwards both ways, and the
caller's SSH agent inside the guest. The image needs no SSH server. It is a sketch that tests the
core.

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

  // the guest agent's protocol, from the drivers
  readonly dialInGuest: (dial: Guest['dial'], target: GuestTarget) => Promise<Bytes>;
  readonly listenInGuest: (dial: Guest['dial'], target: GuestTarget) => Promise<GuestListener>;
  readonly hostKey: () => Promise<string>;
}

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

When the wake fails, the first channel prints the refusal, such as `MOVING`, and exits with 255.

## Opening something over a login

Each channel asks the core again, with the login's check. So a caller whose rights went opens
nothing more, and a program after a forced sleep wakes the imp again.

| Channel                             | Call                                          | Counts as | Wakes |
| ----------------------------------- | --------------------------------------------- | --------- | ----- |
| a shell, a command, `sftp`          | `openProgram`                                 | `exec`    | yes   |
| `-L`, a port or socket in the guest | `openGuest`, then `dialInGuest`               | `ssh`     | yes   |
| `-R`, a listener in the guest       | `openGuest` with `countAs: null`, then listen | nothing   | yes   |
| a client of that listener           | `openGuest` with `mode: 'wait'`, then accept  | `ssh`     | no    |
| `-A`, the caller's agent            | a listener in the guest, as for `-R`          | nothing   | yes   |

```ts
const openForward = async (login: Login, target: GuestTarget): Promise<Bytes | Refused> => {
  if (!isInsideGuest(target)) {
    return buildRefused('FORBIDDEN', "a forward reaches only the guest's own loopback and sockets");
  }

  const guest = await needs.imps.openGuest(
    { id: login.impID, by: login.by, signal: login.caller.ended },
    { countAs: 'ssh', mode: 'wake' },
  );

  if (isRefused(guest)) {
    return guest;
  }

  try {
    const stream = await needs.dialInGuest(guest.dial, target);

    return {
      close: () => {
        stream.close();
        guest.end();
      },
    };
  } catch (error) {
    guest.end();
    throw error;
  }
};
```

## Hard case: the agent's socket after a forced sleep

With `-A` the guest has a socket that leads to the agent on the caller's machine. The listener dies
with its VM, and impd may hear of that late. So before each program the feature compares the VM that
runs with the VM that the socket was made in.

```ts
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
      : { vmID: guest.vmID, listener: await needs.listenInGuest(guest.dial, AGENT_SOCKET) };
  } catch {
    return null;
  } finally {
    guest.end();
  }
};
```

The key never enters the guest. A login has at most 16 agent channels, and a client past them is
closed at once, so `ssh-add` fails fast.

## What it keeps

No table, hook, loop or stored work. On disk it has the host's SSH key, made once and readable by
impd alone, so clients see the same host after a restart. In memory it has the logins and what they
opened.

The listener opens in `open`. One that can't start [ends the start](../core/start-and-stop.md), and
the log names the port or the key file. The closing ends every connection before any imp sleeps, so
clients see an end and not a hang.

There is no procedure. Bound keys are added and removed through `tokens.*`, which the
[access service](../services/access.md) serves. `uses.ssh` on the imp shows that a login keeps it
awake.

## Constraints

- An unknown user, an unknown key, a bad signature, a hidden imp and a key without rights get the
  same answer.
- A key that is only offered, with no signature yet, never sets who logs in.
- At most 32 connections wait to log in, for 30 seconds and 6 tries. One more is closed at once.
- impd asks a client for a sign of life every 15 seconds and drops it after three misses. Without
  that, a client that vanished would keep its imp awake for good.
- Removing the token or its key ends the connection, and all it opened. A line that goes from
  `authorized_keys` stops only the next login.
- `-L` reaches the guest's loopback and its sockets, and never `/run/imp`. `-R` listens on the
  guest's loopback, whatever address the client names.
- A forward has at most 64 connections at once.
- Each program, forward and listener writes an audit row that names the key or the token.
- Of the client's variables only `LANG` and `LC_*` reach the program.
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

| Behaviour                                  | Here                                      | Test                                                                       |
| ------------------------------------------ | ----------------------------------------- | -------------------------------------------------------------------------- |
| a refused login wakes nothing              | kept                                      | "it never wakes the imp for a refused login"                               |
| a login with no channel wakes the imp once | kept                                      | "it wakes the imp once for a login that opens no channel"                  |
| a moving imp answers on the channel        | kept                                      | "it answers a channel to a moving imp with MOVING and exit status 255"     |
| a vanished client is dropped               | kept                                      | "it drops a logged-in client that stops answering keepalives"              |
| the agent's socket comes back after a wake | kept                                      | "it gives a session in a new VM, after a wake, a new agent socket at once" |
| impd runs on when SSH can't start          | changed: the start ends, as for each part | the builder writes one                                                     |

## Where it strains

- **Programs are a service.** They start through [programs](../services/programs.md), which has the
  rules for credentials and environments.
- **Forwards look like [tunnels](./tunnels.md).** The two share the agent's protocol in the driver,
  and neither calls the other. The limit of 64 is written in both.

## Builder decides

- how `ssh2`'s events are turned into these calls, and the wording of errors on a terminal
- where the host key is made, as long as an unreadable one is made again before it is stored

## Done when

- [ ] "it gives one answer to every login that fails"
- [ ] "it wakes nothing for a refused login"
- [ ] "it lets the use go when the client leaves during the wake"
- [ ] "it opens no channel once the key was removed"
- [ ] "it wakes the imp again for a program after a forced sleep"
- [ ] "it makes the agent's socket again in a new VM"
- [ ] "it closes every connection before an imp sleeps"
