# The credential broker

How does a program in a guest use a credential that it never sees? It sends its requests through the
broker, a proxy on the host. The broker finds out which imp is calling, asks for the credential that
this imp may use for that host, adds it, and sends the request on.

[Secrets and grants](../services/secrets-and-grants.md) decides who may use what, and makes the
credential. This feature owns the connection: the listener, TLS, the guest's set-up, imp identity
tokens and the audit of what was sent.

```mermaid
flowchart LR
  guest["guest"] -->|CONNECT host:port| front["front: whose address is this?"]
  front -->|granted host, port 443| tls["TLS ends here: check, add the credential"]
  front -->|any other| tunnel["plain tunnel, if the policy allows it"]
  tls --> far["the real host"]
  tunnel --> far
```

## What it needs

```ts
// features/credential-broker
export interface AuditRow {
  readonly id: string;
  readonly impID: ImpID; // the row outlives the imp, and keeps the name and project of its time
  readonly kind: 'sent' | 'refused';
  // …name, project, host, path with no query, status, reason, bytes and time, as today,
  // and the labels and owner of the imp
}

export interface BrokerTables {
  readonly own: { readonly broker_audit: AuditRow };
  // which certificate this host last put in the guest
  readonly perImp: {
    readonly broker_trust: { readonly impID: ImpID; readonly certificate: string };
  };
}

export interface BrokerDeps
  extends
    Pick<Grants, 'listVariables' | 'isGranted' | 'followGrants'>,
    Pick<Secrets, 'readCredential' | 'rejectCredential'>,
    Pick<NetworkPolicy, 'pickTunnelAddress' | 'keepsTunnel' | 'onNarrowed'>,
    // for the lists of the audit
    Pick<Access, 'canSee' | 'canSeeRow'> {
  // no call that waits for an imp or wakes one
  readonly imps: Pick<Imps, 'findLease' | 'readImp' | 'writeImp' | 'followImps'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly appendEvent: Core['events']['append'];

  // adapters
  readonly certificate: string; // of this host's own authority, the one that guests trust
  readonly issueCertificate: (host: string) => Promise<Certificate>; // signed by it
  readonly install: (guest: Guest, certificate: string, signal: Stop) => Promise<void>;
  readonly listen: (answer: (guest: Connection, source: string) => void) => Promise<BrokerListener>;
  readonly dial: (address: string, port: number) => Promise<Connection>;
  readonly identity: IdentitySettings | null; // null: IMP_IDENTITY_ISSUER isn't set

  readonly proxyPort: number; // IMP_BROKER_PORT
  readonly nowMs: () => number;
  readonly log: Log;
}

export interface BrokerListener {
  readonly close: () => Promise<void>;
}

export interface IdentitySettings {
  readonly issuer: string;

  // a file that only impd reads; written whole, so no crash leaves half of it
  readonly readKeys: () => Promise<IdentityKeys | null>;
  readonly writeKeys: (keys: IdentityKeys) => Promise<void>;
}

export interface IdentityKeys {
  readonly current: SigningKey;
  readonly next: { readonly key: SigningKey; readonly fromMs: number | null } | null;
}

export interface SigningKey {
  readonly id: string;
  readonly privateKey: string;
}

export interface CredentialBroker extends Feature, ApiPart {
  // for the programs service, through addSetUp
  readonly prepareGuest: SetUp['prepare'];
}
```

`Completed`, `OutgoingRequest` and `Tunnel` are in the contracts of
[secrets and grants](../contract/services/secrets-and-grants.ts) and
[network policy](../contract/services/network-policy.ts). Those services never learn of the broker,
which registers with `onNarrowed` and `followGrants` while it is made. The
[programs service](../services/programs.md) gets `prepareGuest` with `addSetUp`.

## Setting up a guest

A guest needs this host's certificate among its roots, variables that point its tools at the proxy,
and a placeholder where a tool expects a credential.

```ts
export function createCredentialBroker(deps: BrokerDeps) {
  const tables = deps.openTables<BrokerTables>({
    feature: 'credential-broker',
    own: { broker_audit: 'outlives' },
    perImp: { broker_trust: 'stays' }, // so a guest from another host gets this host's certificate
  });

  // One install for each VM, whoever asks, and then the row through writeImp and putFor. It throws
  // when the install fails, and forgets it, so the next caller tries again. A claimed imp refuses
  // the row: its guest is ready all the same.
  const ensure = createEnsure(deps, tables);

  return {
    name: 'credential-broker',

    // The programs service calls it, perhaps inside a turn. null: no grant.
    prepareGuest: async (guest: Guest, signal: Stop): Promise<GuestSetUp | Refused | null> => {
      const variables = await deps.listVariables(guest.imp.id);

      if (variables === null) {
        return null;
      }

      try {
        await ensure(guest, signal);
      } catch (error) {
        return buildRefused(
          'BROKER_NOT_READY',
          `this imp's certificate could not be installed: ${getErrorMessage(error)}; run the command again`,
        );
      }

      const proxy = `http://${guest.lease.gateway}:${String(deps.proxyPort)}`;

      return { vmID: guest.vmID, env: buildBrokerEnv(proxy, variables) };
    },

    hooks: {
      // for programs that already run, such as after a warm move
      afterStart: async (guest: Guest, signal: Stop) => {
        const rows = await tables
          .select()
          .from('broker_trust')
          .where('impID', '=', guest.imp.id)
          .list();
        const isCurrent = rows[0]?.certificate === deps.certificate;

        if (!isCurrent && (await deps.listVariables(guest.imp.id)) !== null) {
          await ensure(guest, signal).catch((error: unknown) => recordFailure(guest.imp.id, error));
        }
      },

      afterSlotFreed: async (lease: SlotLease, signal: Stop) => {
        await endLease(lease, signal);
      },
    },
    // procedures, readHostInfo, flags, afterImps and open: below
  };
}
```

- **A failure never fails a start.** `recordFailure` writes the event `broker.setup-failed` with the
  reason, because running programs may have no working proxy. An agent that follows events sees it.
  Its next command into the imp tries the install again.
- **A command that must have the broker** gets the refusal `BROKER_NOT_READY` with the reason. Any
  other command starts without the variables. The rule is on
  [the programs page](../services/programs.md).
- The row is written after the install. A kill between the two installs again, and an install of the
  same bundle writes nothing to the guest's disk.
- The row records only the last install. After a checkpoint restore, the disk may lack the
  certificate although the row is there. So in each new VM a command asks `ensure`, and never relies
  on the row.
- An install runs as root in the guest, and ends within the 10 s of the hook or of the programs
  service. The bundle is the guest's own roots with the certificate added, or the host's roots when
  the guest has none.

## Finding whose connection it is

The guest's address is the only proof of who is calling, and an address can pass to another imp. So
the broker asks `findLease` before the first wait and after each one, and compares the lease.

```ts
async function openTunnel(source: string, host: string, port: number, guest: Connection) {
  const lease = deps.imps.findLease({ address: source });

  if (lease === null) {
    return guest.close(); // no answer, and no audit row: nobody knows whose it would be
  }

  const picked = await deps.pickTunnelAddress(lease.impID, host);

  if (deps.imps.findLease({ address: source })?.leaseID !== lease.leaseID) {
    return guest.close(); // another guest has the address by now
  }

  if (isRefused(picked)) {
    return refuse(guest, lease, 403, picked.message);
  }

  // listed before the dial, so that whatever ends it from here on finds it
  const tunnel = { lease, host, address: picked.address, close: () => guest.close() };
  open.add(tunnel);

  try {
    const far = await deps.dial(picked.address, port);
    const mayStay = await deps.keepsTunnel(lease.impID, tunnel);

    if (!mayStay || deps.imps.findLease({ address: source })?.leaseID !== lease.leaseID) {
      far.close();

      return guest.close();
    }

    await relay(guest, far);
  } finally {
    open.delete(tunnel);
  }
}
```

- Each connection is listed under its lease as soon as it's accepted, so a sleep, a stop or a freed
  slot finds it at any point.
- The name is looked up once, and only the address that was checked is dialled.
- A granted host on port 443 goes to TLS. On another port it is a plain tunnel with no credential.
- When a policy gets narrower, the listener closes each tunnel that `keepsTunnel` refuses.
- A tunnel doesn't count as use of the imp. The guest's own open connection keeps it awake, through
  [guest activity](../services/guest-activity.md).
- The audit rows are those of `refuse` and of a request to a granted host. A plain tunnel that opens
  leaves none.

## A request to a granted host

1. The TLS server for this lease and host reads the request. Another name in `Host` gets 421.
2. `findLease` gives the lease, and `readImp` the imp's name, project, labels and owner as they are
   now.
3. `readCredential` checks the grant and its filter, and gives the credential. `null` means that the
   grant is gone.
4. `findLease` again. When the lease changed, the connection closes with no answer.
5. The broker drops the guest's own copies of the headers it sets, adds the credential last, and an
   identity token when the rule asks for one.
6. It sends the request, streams the answer back, and writes the audit row when the body ends.

| The guest sees | Because                                                                     | What an agent can do                             |
| -------------- | --------------------------------------------------------------------------- | ------------------------------------------------ |
| 403            | no grant, a request outside its filter, or a tunnel that the policy refuses | read `audit.refused`, change the grant or policy |
| 400, 421       | a bad upgrade, or a `Host` for another name                                 | fix the request                                  |
| 502            | no token could be made, or the far side can't be reached                    | read `secrets.list` for the secret's state       |
| 503            | more than 256 connections from one imp                                      | close some                                       |

- After a 401, a request without a body goes once more when `rejectCredential` of the secrets
  service allows it. A request with a body never does.
- A redirect is passed on and never followed.
- A websocket is listed before its grant is read. When the grant goes, it closes with 1008.
- After grants change, the follower asks `isGranted` for each open pair of imp and host, and ends
  those that lost it. It waits until they have ended.

## When the guest goes

A sleep or a stop leaves the slot with its imp, and `afterSlotFreed` doesn't run. So `afterImps`
begins to follow imps, and when a VM ends, the broker closes what that guest had open:

```ts
deps.imps.followImps('all', ({ before, after }) => {
  if (before !== null && before.vmID !== null && after?.vmID !== before.vmID) {
    closeConnections(before.id); // at once, in this call, with no wait
  }
});
```

The core reports the end of a VM before the commit of the next start, so a connection of the next VM
is never in the list yet.

`afterSlotFreed` runs when the address may go to another imp. The device is gone by then, so nothing
new can arrive. `endLease` makes sure that nothing old is left for the next guest at this address:

1. Open a connection from the host to the broker's own listener. The kernel hands connections over
   in order, so when this one arrives, each earlier one has been seen.
2. Close every connection and TLS server of the lease, and drop its counts.

A step that fails throws, the slot stays taken, and the core asks again.

## Imp identity tokens

With an issuer set, a rule may ask for a signed token that names the imp. It lasts 55 s, and its
audience is the host as the guest names it. The far side checks it with the keys from
`identity.jwks`.

- `identity.stageKey` sets the time of a switch to a new key. The new key is on disk before the time
  is. A key without a time is dropped at the next start, and a due switch is made then. It answers
  `CONFLICT` while a switch is waiting, and `BAD_REQUEST` for a time that isn't in the future.
- With no issuer, both procedures answer `PRECONDITION_FAILED` and name `IMP_IDENTITY_ISSUER`. A
  request whose rule asks for a token goes out without one, and the far side refuses it.
- Each token applies a switch that is due, so a late timer changes nothing.

## The audit

`audit.list` gives the requests that were sent, and `audit.refused` the others with their reason,
the newest first. Any caller who may read may ask, for one imp or for all.

- One transaction adds a row and removes the oldest ones past 1000 for the imp and kind, and past
  100,000 in all. `Tables.remove` matches equal values only, so the feature reads the rows to go and
  removes each by its ID. That is one or two for each new row.
- A refused imp gets at most 20 rows a second.
- Nobody waits for a row. A failed one is logged, and a kill loses those not yet written.
- A live imp's rows are judged by what the imp is now, with `canSee`, and a removed one's by the
  name, project, labels and owner on the row, with `canSeeRow`.
- A row from before migration 094 has no labels and no owner. Once its imp is removed, a grant on
  labels or an owner doesn't reach that row.

## What it adds to the API

| Declares       | Holds                                                                             |
| -------------- | --------------------------------------------------------------------------------- |
| `procedures`   | `audit.list`, `audit.refused`, `identity.jwks`, `identity.stageKey`               |
| `readHostInfo` | the issuer of identity tokens, or `null`                                          |
| `flags`        | `secretIdentity`: whether an issuer is set                                        |
| error codes    | `BROKER_NOT_READY`, with the reason in its message, in this feature's `public.ts` |

The `audit` group is shared: `audit.calls` belongs to [access](../services/access.md).

## What can arrive in the middle

| Event                             | What happens                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------- |
| impd is killed                    | every connection ends, guests connect again, and VMs run on with their set-up           |
| the imp sleeps or stops           | the follower ends its connections; those of the guest it wakes to are new ones          |
| the guest dies during the install | the install fails, and the next VM starts again                                         |
| two commands ask at once          | they wait for one install                                                               |
| a grant goes during a request     | that one may end, and the next is refused                                               |
| the imp gets a new project        | the next audit row and identity token have the new name                                 |
| the certificate files are lost    | impd makes a new authority, and each granted guest gets it at its next start or command |
| the listener can't open           | impd doesn't start, and says which port                                                 |

## Today's behaviour

| Behaviour                                           | Here                                           | Held by                                                                                              |
| --------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| no lease, no answer and no row                      | kept                                           | `it records no audit row for a connection from a slot with no imp`                                   |
| a lease that ends during a wait ends the connection | kept                                           | `it closes a granted connection whose lease retires while its head arrives, and opens no terminator` |
| the same bundle isn't written again                 | kept                                           | `it leaves the bundle file as it was when the same bundle is installed again`                        |
| a failed install is tried by the next command       | kept                                           | `it tries a failed install again on the next exec`                                                   |
| a request outside the filter makes no token         | kept                                           | `it mints no token for a request the grant’s filter refuses`                                         |
| a start installs only after a warm move             | changed: also a granted imp's first start here | the builder writes `it installs this host's certificate at a granted imp's first start`              |
| a failed set-up shows only in impd's log            | changed: an event, and a refusal               | the builder writes `it leaves the imp running and stores an event when the install fails`            |

## Builder decides

- how TLS servers are kept, with one for each host and lease, since Bun can't pick a certificate by
  name
- the limits on heads, bodies and times, which move as they are
- where the audit's buffer sits, and how many rows it holds before it drops the newest

## Designer's calls

- A granted imp's first start waits for one install. In return one rule serves a new imp, a warm
  move and a restored backup.
- The broker reads no secret and makes no provider token. It gets a finished credential.
- **Assumed:** `install` on an unchanged guest takes well under a second. Measure it first. When it
  doesn't, install at a start only for an imp whose memory came from another host.

## The rows that are there today

The migration turns the mark `trust_pending` into `broker_trust`. It writes no rows and drops the
mark, so each granted imp installs once more at its next start. That changes nothing in a guest that
has the same bundle.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/`.

- [ ] `it sends nothing for a guest whose address passed to another imp during a wait`
- [x] A tunnel that was dialling when the policy got narrower is closed:
      `it closes the connection to the tunnel target when the guest is cut off as the target connects`
      in `features/credential-broker/proxy/broker-front.test.ts`
- [ ] `it installs this host's certificate in a granted guest that arrives with its memory`
- [ ] `it installs again in a new VM after a checkpoint restore`
- [ ] `it leaves the imp running and stores an event when the install fails`
- [ ] `it installs once more after a kill between the install and its row`
- [ ] `it keeps a slot taken while a connection of its old guest is open`
- [ ] `it closes a websocket when its grant goes, before the revoke answers`
- [x] At most 1000 rows of a kind are kept for one imp: `it keeps the newest audit rows of each imp`
      and `it keeps the newest refused rows of each imp` in
      `features/credential-broker/broker-service.test.ts`
- [ ] `it ends a sleeping guest's connections, and none of the guest that wakes`
- [x] `audit.list` for all imps shows a removed imp's rows to a caller whose grant selects only the
      imp's project, or only the name of an imp in no project:
      `#audit.list keeps showing the broker entries of a destroyed project imp to a grant naming that project only`
      and
      `#audit.list keeps showing the broker entries of a destroyed plain imp to a names grant matching its name`
      in `surface/create-audit-routes.test.ts`
- [x] `#audit.list keeps showing the broker entries of a destroyed imp to a grant on its labels` in
      `surface/create-audit-routes.test.ts`
- [x] `#audit.list keeps showing the broker entries of a destroyed imp to a grant on its owner` in
      `surface/create-audit-routes.test.ts`
- [ ] `it names IMP_IDENTITY_ISSUER when no issuer is set`
- [ ] The listed tests that are kept pass against the new folder.
- [x] On real Firecracker, `scripts/test-e2e.sh --only connectors` passes: both tests in
      `services/daemon/e2e/journey-connectors-github.test.ts` and the one in
      `services/daemon/e2e/journey-connectors-custom.test.ts`
