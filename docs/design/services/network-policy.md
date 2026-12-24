# What each guest may reach

What may each guest reach, and how do the stored rules and the firewall stay equal?

A guest's traffic is judged in four places: the host's firewall, the DNS answers it gets, the
broker's tunnels and the private networks it is on. This service owns the rules and applies them in
all four. One change is a commit and then a firewall write, and either can fail, so the design is
mostly about what holds between the two.

## The call

```ts
await policy.setPolicy(imp.id, by, { mode: 'box', allow: ['github.com', '*.npmjs.org'] });
// { policy: {…}, stillOpen: null }
// or refused: MOVING (the claim's own words), FIREWALL_REFUSED, POLICY_NOT_IN_FORCE
```

```ts
// services/network-policy
export interface EgressPolicy {
  readonly mode: 'open' | 'public' | 'box' | 'none';
  readonly allow: readonly string[]; // only for "box": names, *.suffixes, addresses and CIDRs
}

export interface PolicyAnswer {
  readonly policy: EgressPolicy; // stored, and in force for each new connection

  // null when every connection that the policy forbids has ended; else why some may still be open
  readonly stillOpen: string | null;
}

export interface NetworkPolicy extends Feature {
  readonly setPolicy: (
    id: ImpID,
    by: Check,
    policy: EgressPolicy,
  ) => Promise<PolicyAnswer | Refused>;

  // a stored value that can't be read gives mode "none"
  readonly readPolicy: (id: ImpID, trx?: Trx) => Promise<EgressPolicy>;

  readonly join: (id: ImpID, by: Check, network: string) => Promise<readonly string[] | Refused>; // warnings
  readonly leave: (id: ImpID, by: Check, network: string) => Promise<Refused | null>;
  readonly readNetworks: (id: ImpID, trx?: Trx) => Promise<readonly string[]>;

  // for whoever creates an imp
  readonly toValue: (value: {
    readonly policy: EgressPolicy;
    readonly networks: readonly string[];
  }) => PartValue;

  // For a tunnel that leaves from the host, where the firewall can't see whose it is. Looks the name
  // up once: dial the address that comes back, and nothing else.
  readonly pickTunnelAddress: (
    id: ImpID,
    host: string,
  ) => Promise<{ readonly address: string } | Refused>;

  // Whether an open tunnel may stay, by the name and the address it was opened with.
  readonly keepsTunnel: (
    id: ImpID,
    tunnel: { readonly host: string; readonly address: string },
  ) => Promise<boolean>;

  // Told after a narrower policy is in force, and waited for.
  readonly onNarrowed: (listener: (impID: ImpID) => Promise<void>) => void;
}

export interface PolicyNeeds {
  // no withImp, no tryWithImp and no openGuest: see "The queue"
  readonly imps: Pick<Imps, 'listImps' | 'writeImp' | 'findGuest' | 'readLease' | 'followImps'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly enforcement: EgressEnforcement; // nftables on Linux, imp-net on macOS
  readonly isGranted: (id: ImpID, host: string) => Promise<boolean>; // from secrets and grants
}
```

- `networks` and `owed_flushes` are the service's `own` tables. The second lists connections to end.
- `egress_policies` is a "part" of the imp, and `network_members` a "right".

`EgressEnforcement` is the contract in [the macOS network design](../macos/imp-net.md#contracts). On
Linux its adapter writes an nftables table.

| Who uses it                                     | For what                                          |
| ----------------------------------------------- | ------------------------------------------------- |
| `features/imps-api`                             | the policy and networks of a new imp, and changes |
| `features/credential-broker`                    | `pickTunnelAddress`, `keepsTunnel`, `onNarrowed`  |
| [images](./images.md), through the feature list | the policy `public` for helper imps               |
| `features/moves`                                | `readNetworks`, to say what stays behind          |

`features/telemetry` owns the byte counters.

## A change

```ts
// store() is one transaction: writeImp for the proof, then the policy and the connections to end
const setPolicy: NetworkPolicy['setPolicy'] = (id, by, policy) =>
  queue.run(async () => {
    const stored = await store({ id, by }, policy);

    if (isRefused(stored)) {
      return stored;
    }

    const release = holdAnswersTo(id, policy); // DNS answers must fit the old rules and the new
    const applied = await applyRows().finally(release);

    if (applied.kind === 'failed') {
      const back = await store({ id, by: 'impd' }, stored.before);
      await applyRows();

      return isRefused(back)
        ? buildRefused(
            'POLICY_NOT_IN_FORCE',
            `stored, and applied once the move ends: ${applied.why}`,
          )
        : buildRefused('FIREWALL_REFUSED', `the old policy stays: ${applied.why}`);
    }

    const tunnels = await tellListeners(id); // why one may still be open, or null
    const flushed = await flushOwed();

    return { policy, stillOpen: tunnels ?? flushed };
  });
```

- **Every new connection meets the stored policy** once the call has answered with `policy`.
- **`stillOpen` isn't a failure.** The policy stands, and a connection from before it may live on.
  The connections to end were stored in the policy's own commit, so the 30 s timer and each start
  try again until they have ended.
- **A claim can land while the firewall works.** The core then refuses to put the old policy back.
  The new one stays stored, a move carries it, and the answer is POLICY_NOT_IN_FORCE. The move may
  be given up, for example when a lease refuses its stop, and the guest then runs on. So the service
  follows all imps, hidden ones too, and applies the rows again when a claim ends. When that fails,
  the 30 s timer tries until it works.
- **`unknown` from the enforcement counts as a failure.** The old rows go back, and the whole table
  is applied again.
- After a narrower policy, the broker asks `keepsTunnel` for each open tunnel, and ends those that
  may not stay. A listener that throws leaves its reason in `stillOpen`.

## The queue

Changes of policies, networks and names run one at a time, for the whole host. `beforeStart` waits
in the same queue while the core holds the imp's turn. If a change waited for a turn from inside the
queue, both would wait for ever. So `PolicyNeeds` has no call that waits for an imp, and the
compiler refuses one. A change takes no turn, which also lets a policy change work during a long
boot.

## Starting a guest

`beforeStart` answers at once when the applied table has this imp's lease with its stored policy.
Otherwise it applies the table first. It refuses when the policy isn't `open` and the table can't be
applied. For `public`, it also refuses while the host's own routes can't be read.

- An `open` imp starts without a firewall, and host info says that the firewall is off and why.
- `imps.readLease` has the guest's addresses when `beforeStart` runs, so they are in the table
  before its device comes up.
- `afterSlotFreed` takes the lease out of the table, ends its connections, drops its learned
  addresses and waits for DNS queries of the old guest. The slot stays taken until that is done.

## Private networks

Imps on one network reach each other over IPv4 past their policies, and find each other by name. A
guest's `db` and `db.lab.internal` both give the peer's address, for 5 s.

- A join and a leave write the row, then the table. A leave ends the connections of each pair that
  shares no network any more. When the table is refused, the row goes back as a policy does.
- The members table is a "right", so a leave and a removed network reach a moving imp too. A join is
  refused for one.
- Two members with one label both get no name.
- A join answers with a warning when a stricter imp gets a peer that could relay for it. It counts
  the peers that the caller can't see, and never names them.
- Traffic between peers doesn't wake a peer.

## Guest DNS

Guests in `public`, `box` and `none` get DNS from impd, whichever server they ask. An `open` imp
does when it is on a network and asks one of the host's servers.

1. `findGuest` maps the source address to an imp. No imp, no answer.
2. A name on a private network is answered at once, also under `none`.
3. A host that the broker serves for this imp resolves, and opens no address in the firewall.
4. In `box`, a name that isn't on the list is refused with a reason that DNS tools show, and never
   goes upstream.
5. After the upstream has answered, the service asks `findGuest` and the policy again. The address
   may belong to another guest by now.
6. In `box`, the answer's addresses go into the firewall. Only then does the guest get the reply.

A learned address stays for the life of the answer, from 5 minutes to a day, and at most 4096 stay
for each imp. The guest's TTL is cut to 5 minutes, so it asks again in time. All numbers are
today's.

## What a copy brings along

|        | Policy | Networks                                              |
| ------ | ------ | ----------------------------------------------------- |
| fork   | yes    | no                                                    |
| move   | yes    | no: reported as left behind                           |
| backup | yes    | yes, and a missing network is made in the same commit |

One part carries both, because a feature has one. Its rule is `carry` on each path. Its `write`
skips the networks for a fork, and returns them as `Left` for a move. A policy that this impd can't
read becomes `none`, and is reported as `Left` as well. Its `narrow` takes away the memberships that
a later copy lacks. A new imp that names a missing network is refused, and doesn't come to be.

## Constraints

- The table is replaced whole, or not at all.
- A policy that can't be read means `none`.
- The table only drops and rejects. It never accepts what the host's own rules refuse.
- In every mode, a guest can't reach link-local addresses or the tailnet range directly.
- In `box`, a listed CIDR is allowed before the private ranges are refused, and a learned address
  only after. So a name that resolves to a private address stays blocked, and a CIDR opens one on
  purpose.
- In `public`, traffic leaves only by the interface of a default route.
- A tunnel dials the one address that was checked. A second lookup never happens.
- While a change is under way, a DNS answer must fit the old rules and the new.
- One parser reads an entry of `allow`, for the firewall, DNS and tunnels alike.
- `beforeImps` applies the table and starts DNS, before any cut wake goes on.

## Today's behaviour

| Behaviour                                               | Here                                                       | The test that holds it                                                              |
| ------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| A refused table leaves the old policy                   | kept                                                       | "it leaves the old policy in place, and flushes nothing, when nft refuses a change" |
| A policy change works in any state, and takes no turn   | kept                                                       | `egress-service.test.ts`                                                            |
| A restrictive imp doesn't start without a firewall      | kept                                                       | "it refuses to boot an imp whose policy is none without nft"                        |
| A failed flush fails the call, with the policy in force | changed: `stillOpen`, and tried again                      | "it rejects for a failed IPv4 flush only once the IPv6 flush has ended", rewritten  |
| After a failed first table, only a restart tries again  | changed: the 30 s timer does too                           | the builder writes one                                                              |
| A change to `public` ends every tunnel                  | changed: a tunnel to an address that `public` allows stays | "it ends every plain tunnel of an imp that becomes public", rewritten               |
| A failed restore removes the networks it made           | dropped: they roll back with the imp                       | "it removes the networks a failed restore made once they are empty"                 |
| A join waits for the imp's turn                         | changed: the write refuses a claimed imp instead           | "it refuses a join of an imp a move marked with MOVING"                             |

## When something happens in the middle

| Event                | Rows stored, table not yet                                | Table applied, connections not yet ended                 |
| -------------------- | --------------------------------------------------------- | -------------------------------------------------------- |
| impd is killed       | the start applies the new rows                            | the start ends them, from their rows                     |
| the host reboots     | the same, and no connection is left                       | nothing is left                                          |
| the guest stops      | the table is right for its next start                     | the flush goes on, by address                            |
| the imp is destroyed | its rows go, and the freed slot takes it out of the table | the same                                                 |
| a move claims it     | POLICY_NOT_IN_FORCE if the table fails                    | the flush goes on, since it needs no write about the imp |
| an upgrade of impd   | the old table stays until the new impd replaces it whole  | the start ends them                                      |

## What holds each boundary

| Boundary                              | Held by                                              | What that can't see                                   |
| ------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------- |
| The queue never waits for an imp      | a type: `PolicyNeeds`                                | a function passed in that waits; `isGranted` must not |
| No policy is written for a moving imp | a type: `putFor` wants the proof                     | nothing known                                         |
| Rows and firewall agree               | the queue, the timer and a test that fails each step | somebody who edits the host's firewall by hand        |

## Builder decides

- how rows become nftables scripts, and how waiting scripts are joined
- how the table's state is compared with a lease and its policy

## Designer's calls and assumptions

- Rules by domain, path or port get a field beside `mode` when they come, in this one type, so Linux
  and macOS read one format. Nothing here blocks them. A path rule is the broker's to enforce.

## Build steps

1. Put today's egress and network code behind `NetworkPolicy`, changing nothing.
2. Move the two policy columns into this service's table, with the part.
3. Write changes through `writeImp`, and drop the turn from a join.
4. Store the connections to end, and answer `stillOpen`.
5. Put nftables behind `EgressEnforcement`.

## Done when

- [ ] "it puts the old policy back when the firewall refuses the new one"
- [ ] "it keeps the new policy, and says so, when a move claims the imp before the old one is back"
- [ ] "it applies the stored policy when a claim ends"
- [ ] "it ends old connections after a kill between the table and the flush"
- [ ] "it answers with the policy and stillOpen when a flush fails, and the next pass ends them"
- [ ] "it changes a policy while the imp boots"
- [ ] "it starts an imp from the table in force, without writing it again"
- [ ] "it takes a moving imp off a network, and refuses to put one on"
- [ ] "it reports the networks that a move left behind"
- [ ] "it makes a restored imp's missing network, and leaves none when the restore is refused"
- [ ] "it drops a DNS answer when the address changed hands during the lookup"
- [ ] a type test in which `PolicyNeeds` with `withImp` doesn't compile
