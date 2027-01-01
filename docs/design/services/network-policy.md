# What each guest may reach

A guest's traffic is judged in four places: the host's firewall, the DNS answers it gets, the
broker's tunnels and the private networks it is on. This service owns the rules and applies them in
all four. A change is a commit and then a firewall write, and either can fail. Most of this page is
about what holds between the two.

## The call

```ts
await policy.setPolicy(imp.id, by, { mode: 'box', allow: ['github.com', '*.npmjs.org'] });
// { policy: {…}, stillOpen: null }
// or refused: MOVING (the claim's own words), FIREWALL_REFUSED, POLICY_NOT_IN_FORCE
```

The types are in [`contract/services/network-policy.ts`](../contract/services/network-policy.ts),
and the driver's in
[`egress-enforcement.ts`](../../../services/daemon/src/services/network-policy/egress-enforcement.ts).

- `networks` and `owed_flushes` are the service's `own` tables. The second lists connections to end.
  Each row names a lease ID. It goes when its connections have ended, when the lease does, or when
  the policy that asked for it is put back.
- The service calls `deps.openTables<PolicyTables, 'network_members'>` with the generated row types.
  It marks `egress_policies` as `'part'` and `network_members` as `'right'`.

On Linux, `EgressEnforcement` writes an nftables table, in `drivers/enforcement`. On macOS it is
[`imp-net`](../macos/imp-net.md). The driver gets one whole policy, keyed by lease ID, and looks
nothing up. The service answers `networks.*` and the policy calls itself.

| Who uses it                                                      | For what                                          |
| ---------------------------------------------------------------- | ------------------------------------------------- |
| [`features/imps-api`](../features/imps-api.md)                   | the policy and networks of a new imp, and changes |
| [`features/credential-broker`](../features/credential-broker.md) | `pickTunnelAddress`, `keepsTunnel`, `onNarrowed`  |
| [images](./images.md), through the feature list                  | the policy `public` for helper imps               |
| [`features/moves`](../features/moves.md)                         | `readNetworks`, to refuse a sleeping member       |

[`features/telemetry`](../features/telemetry.md) owns the byte counters.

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
      const back = await store({ id, by: 'impd' }, stored.before); // and drops its owed flushes
      const again = await applyRows();

      if (isRefused(back) && back.code === 'NOT_FOUND') {
        return back; // the imp was removed meanwhile
      }

      return isRefused(back) || again.kind === 'failed'
        ? buildRefused('POLICY_NOT_IN_FORCE', `stored, and tried again every 30 s: ${applied.why}`)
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
- **When the old rows can't be applied either,** the answer is POLICY_NOT_IN_FORCE as well: the old
  policy is stored, and nobody knows which table is in force.
- **`unknown` from the enforcement counts as a failure.** The old rows go back, and the whole table
  is applied again.
- After a narrower policy, the broker asks `keepsTunnel` for each open tunnel, and ends those that
  may not stay. A listener that throws leaves its reason in `stillOpen`.

## The queue

Changes of policies, networks and names run one at a time, for the whole host. `beforeStart` waits
in the same queue while the core holds the imp's turn. If a change waited for a turn from inside the
queue, both would wait for ever. So `PolicyDeps` has no call that waits for an imp, and the compiler
refuses one. A change takes no turn, which also lets a policy change work during a long boot.

## Starting a guest

`beforeStart` answers at once when the applied table has this imp's lease with its stored policy.
Otherwise it applies the table first. It refuses with `POLICY_NOT_IN_FORCE` when the policy isn't
`open` and the table can't be applied, and `hookCodes` has that code for a start. For `public`, it
also refuses while the host's own routes can't be read.

- An `open` imp starts without a firewall, and host info says that the firewall is off and why.
  `listWarnings` gives `FIREWALL_OFF` for it.
- `checkFit` answers for a new imp as `beforeStart` would, and refuses a network that isn't there.
- `imps.findLease` has the guest's addresses when `beforeStart` runs, so they are in the table
  before the guest runs. The table drops what comes from a device that it doesn't name.
- A memory fork gets its lease on its first wake, so the table leaves it out until then.
- A sleeping or a stopped imp keeps its lease, and the table keeps it too. `afterSlotFreed` comes
  after a removal, or after a start replaced the lease. It takes the old lease out of the table,
  ends its connections, drops its learned addresses and waits for DNS queries of the old guest. The
  slot stays taken until that is done.

## Private networks

Imps on one network reach each other over IPv4 past their policies, and find each other by name. A
guest's `db` and `db.lab.internal` both give the peer's address, for 5 s.

- A join and a leave write the row, then the table. A leave ends the connections of each pair that
  shares no network any more. When the table is refused, the row goes back as a policy does.
- A leave or network removal uses `revokeFor` on `network_members`, even for a moving imp. A join or
  a rollback that restores membership needs a fresh
  [write proof](../core/holding-an-imp.md#what-a-write-proof-allows). A claim blocks both.
- Two members with one label both get no name.
- Removing a network takes its members off it in the same commit, and then ends the connections
  between them.
- A join answers with a warning when a stricter imp gets a peer that could relay for it. It names
  the peers for which `canSee` says yes, and counts the others.
- `networks.list`, `join` and `leave` answer with only the members that the caller may see. They
  don't count the others, because nobody can act on the number, and it tells a limited caller when
  others come and go. `networks.warnings` gives the warnings of a join again, for one imp.
- Traffic between peers doesn't wake a peer.

## Guest DNS

Guests in `public`, `box` and `none` get DNS from impd, whichever server they ask. An `open` imp
does when it is on a network and asks one of the host's servers.

1. `findLease` maps the source address to an imp. No imp, no answer.
2. A name on a private network is answered at once, also under `none`.
3. A host that the broker serves for this imp resolves, and opens no address in the firewall.
4. In `box`, a name that isn't on the list is refused with a reason that DNS tools show, and never
   goes upstream.
5. After the upstream has answered, the service asks `findLease` and the policy again. The address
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

One part carries both, because a feature has only one part. Its rule is `carry` on each path. Its
`write` skips the networks for a fork, and returns them as `Left` for a move. A policy that this
impd can't read becomes `none`, and is reported as `Left` as well. Its `narrow` takes away the
memberships that a later copy lacks. A new imp that names a missing network is refused, and isn't
made.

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

| Behaviour                                               | Here                                                       | The test that holds it                                                                   |
| ------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| A refused table leaves the old policy                   | kept                                                       | "it leaves the old policy in place, and flushes nothing, when nft refuses a change"      |
| A policy change works in any state, and takes no turn   | kept                                                       | `egress-service.test.ts`                                                                 |
| A restrictive imp doesn't start without a firewall      | kept                                                       | "it refuses to boot an imp whose policy is none without nft"                             |
| A failed flush fails the call, with the policy in force | changed: `stillOpen`, and tried again                      | "it rejects for a failed IPv4 flush only once the IPv6 flush has ended", rewritten       |
| A change to `public` ends every tunnel                  | changed: a tunnel to an address that `public` allows stays | "it ends every plain tunnel of an imp that becomes public", rewritten                    |
| A failed restore removes the networks it made           | dropped: they roll back with the imp                       | "it makes a restored imp's missing network, and leaves none when the restore is refused" |
| A join waits for the imp's turn                         | changed: the write refuses a claimed imp instead           | "it refuses a join of an imp a move marked with MOVING"                                  |

## When something happens in the middle

| Event                | Rows stored, table not yet                                | Table applied, connections not yet ended                 |
| -------------------- | --------------------------------------------------------- | -------------------------------------------------------- |
| impd is killed       | the start applies the new rows                            | the start ends them, from their rows                     |
| the host reboots     | the same, and no connection is left                       | nothing is left                                          |
| the guest stops      | the table is right for its next start                     | the flush goes on, by lease ID                           |
| the imp is destroyed | its rows go, and the freed slot takes it out of the table | the same                                                 |
| a move claims it     | POLICY_NOT_IN_FORCE if the table fails                    | the flush goes on, since it needs no write about the imp |
| an upgrade of impd   | the old table stays until the new impd replaces it whole  | the start ends them                                      |

## What holds each boundary

| Boundary                         | Held by                                              | What that can't see                                   |
| -------------------------------- | ---------------------------------------------------- | ----------------------------------------------------- |
| The queue never waits for an imp | a type: `PolicyDeps`                                 | a function passed in that waits; `isGranted` must not |
| A claim blocks a policy change   | `writeImp` checks the claim and `putFor` the proof   | whether the caller chose the intended imp             |
| Rows and firewall agree          | the queue, the timer and a test that fails each step | somebody who edits the host's firewall by hand        |

## Builder decides

- how rows become nftables scripts, and how waiting scripts are joined
- how the table's state is compared with a lease and its policy

## Designer's calls and assumptions

- The two adapters of DNS and the reading of the host's routes are functions in `PolicyDeps`, so the
  whole service runs in a test with no socket.

## Build steps

1. Put today's egress and network code behind `NetworkPolicy`, changing nothing.
2. Move the two policy columns into this service's table, with the part.
3. Write changes through `writeImp`, and drop the turn from a join.
4. Store the connections to end, and answer `stillOpen`.
5. Put nftables behind `EgressEnforcement`.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] The old policy is put back when the firewall refuses the new one:
      `it leaves the old policy in place, and flushes nothing, when nft refuses a change` in
      `services/network-policy/egress-service.test.ts`
- [x] `it keeps the new policy, and says so, when a move claims the imp before the old one is back`
      in `services/network-policy/egress-service.test.ts`
- [x] `it applies the stored policy when a claim ends` in
      `services/network-policy/egress-service.test.ts`
- [x] `it ends old connections after a kill between the table and the flush` in
      `services/network-policy/egress-service.test.ts`
- [x] `it answers with the policy and stillOpen when a flush fails, and the next pass ends them` in
      `services/network-policy/egress-service.test.ts`
- [x] `it applies a table that failed at the start on the next pass of the timer` in
      `services/network-policy/egress-service.test.ts`
- [x] `it ends no connection for a policy that was put back` in
      `services/network-policy/egress-service.test.ts`
- [x] The answer is `POLICY_NOT_IN_FORCE` when neither table can be applied:
      `#setPolicy reports that the restored policy is out of force when nft refuses both writes` in
      `services/network-policy/egress-service.test.ts`
- [x] A list, a join, a leave and the warnings name only the members that the caller may see:
      `#networks.list names to a caller whose grant covers dev-* only the imps on the network that match, and none of a project imp that shares a name`
      in `services/network-policy/create-network-policy-part.test.ts` and
      `it names no imp the caller cannot see in a join or a leave of a limited token` in
      `services/network-policy/network-service.test.ts`
- [x] A removed network loses every member: `#removeNetwork takes its memberships with it` in
      `services/network-policy/network-service.test.ts`
- [x] `it changes a policy while the imp boots` in `services/network-policy/egress-service.test.ts`
- [x] `it starts an imp from the table in force, without writing it again` in
      `services/network-policy/egress-service.test.ts`
- [x] An imp that starts on another lease is written into the table again:
      `it writes the table again for an imp that starts on a new lease` in
      `services/network-policy/egress-service.test.ts`
- [x] A grant never reaches the guest that took over its slot:
      `it refuses a grant to a lease whose slot has another lease in the table` and
      `it refuses a grant asked for while a table that gives its slot to another lease waits` in
      `drivers/enforcement/create-nftables-driver.test.ts`
- [x] A moving imp can leave a network and can't join one:
      `it takes a moving imp off a network, and refuses to put one on` in
      `services/network-policy/network-service.test.ts`
- [ ] "it reports the networks that a move left behind"
- [x] A restore makes the network that its imp was on, and makes none when it is refused:
      `it makes a restored imp's missing network, and leaves none when the restore is refused` in
      `features/backups/run-restore.test.ts`
- [x] A DNS answer is dropped when the address changed hands during the lookup:
      `#createQueryHandler answers SERVFAIL to a %s %s query whose lease was replaced by a lease of %s while the upstream held its reply`
      in `services/network-policy/create-query-handler.test.ts`
- [x] a type test in which `PolicyDeps` with `withImp` doesn't compile:
      `it takes no core that can wait for an imp` in `services/network-policy/types.test.ts`
