# How the redesigned impd fits together

impd keeps small computers, called imps, on one host. In this design one part, the core, owns
everything that can happen to an imp. Each feature sits in a folder of its own and asks the core.
You add a feature without reading the others, and a wrong change fails a check.

Read [the target](./target.md) for what the redesign must achieve. This page shows how the parts
work together, and which page settles each question.

```mermaid
flowchart TB
  callers["API, CLI, MCP server"] --> features["features: leases, moves, checkpoints"]
  features --> services["services: access, wake proxy, network policy"]
  features --> core["core: imps, saved files, host memory"]
  services --> core
  core -->|"four hooks and one part"| features
  core --> drivers["drivers: VMs, disks, network, host"]
```

The core knows imps and saved files, and names no feature. It holds the mechanism of capture, saved
files and restore. The calls that clients make for checkpoints and forks are features that use it.
It has a rule for every field of an imp on each of four paths: `new`, `twin`, `same` and `kept`. It
runs the hooks that features hand it, and never knows whose they are. No core file imports a feature
or branches for one.

- **An imp** changes its life only while one caller holds it. That hold is a turn, and it lasts for
  one piece of work.
- **A claim** is a stored mark that keeps everyone but its owner off an imp, for days if need be. A
  move claims the imp that it sends. Once the other host has the imp, all that is left to do here is
  remove it.
- **Saved files** are a disk that never changes, with or without the memory that goes with it. A
  checkpoint, an image and the memory of a sleeping imp are all saved files. They stay while
  somebody holds them, so a pinned checkpoint outlives its imp.
- **A copy** of an imp is always the same two calls: capture the imp into files, then create an imp
  from files. A fork, a move and a restored backup differ in what happens between the two.

## One request that wakes an imp

A browser asks for `http://web.imp.localhost/`, and the imp `web` is asleep.

1. The wake proxy finds the imp by its name and calls `openGuest` with `mode: 'wake'`. The core
   counts the request as a use before it waits for anything, so idle sleep can't slip in between.
2. The core takes the imp's turn, reads the imp again, and runs the caller's check on it as it is
   now. A claimed imp is refused here, in its owner's words.
3. The core asks for host memory. To make room it may put unused imps to sleep. It passes over an
   imp that somebody holds, so two wakes never wait for each other.
4. The core records the network lease that the imp has or gets, still shut. Then each feature's
   `beforeStart` runs. Network policy refuses the wake when it can't enforce the imp's rules. Each
   hook has 10 seconds, and a `beforeStart` that gives no answer refuses the wake.
5. The core stores an operation and runs its steps: launch the VM with its network, load the memory,
   resume. The commit that starts the resume marks the memory as used, so no crash wakes it again.
   When another imp wrote that memory, the network stays shut until the guest has a name, a machine
   ID and SSH keys of its own.
6. One transaction writes that the imp runs. The features that follow imps hear of it after the
   commit.
7. Each feature's `afterStart` runs. The credential broker installs its certificate in the guest.
   When that fails, the core logs it, and the imp stays awake.
8. The proxy sends the request on. When the answer ends, it calls `end()`, and the imp may sleep
   again.

**When impd dies at step 5,** the operation is on record. The next start takes the imp's turn before
anyone else can, and finishes the wake or undoes it. The browser has lost its connection. Its next
request finds the imp awake, or wakes it. After an upgrade the new impd may find work that it
doesn't know. It leaves that work open, starts everything else, and allows only a removal of that
imp.

## Writing a feature

This is the leases feature, cut down to one call and one hook. The [real one](./features/leases.md)
also renews and releases leases, keeps an imp on for a person, names each lease with a label, and
logs events. A lease keeps an imp awake for a caller.

```ts
interface LeaseTables {
  readonly own: Record<never, never>;
  readonly perImp: {
    readonly imp_leases: { impID: ImpID; holder: string; untilMs: number };
  };
}

export const createLeases = (needs: LeaseNeeds) => {
  const tables = needs.openTables<LeaseTables>({
    feature: 'leases',
    own: {},
    perImp: { imp_leases: 'stays' }, // no copy of an imp brings its leases
  });

  const acquireLease = (ask: Ask, holder: string, ttlMs: number) =>
    needs.imps.withImp(ask, async (held) => {
      const guest = await held.start(); // returns at once when the imp runs

      if (isRefused(guest)) {
        return guest;
      }

      return needs.transact(async (trx) => {
        const imp = await needs.imps.writeImp(trx, ask, {}); // changes nothing, only asks

        if (isRefused(imp)) {
          return imp;
        }

        const untilMs = needs.nowMs() + ttlMs;
        await tables.putFor(trx, imp, 'imp_leases', { holder, untilMs });

        return { untilMs };
      });
    });

  const beforeStop = async (imp: Imp, stop: StopNotice) => {
    if (stop.how === 'shutdown' || stop.how === 'restart' || stop.to === 'gone') {
      return null; // nobody may refuse these, and a lease goes on after a restart
    }

    const live = await tables
      .select()
      .from('imp_leases')
      .where('impID', '=', imp.id)
      .where('untilMs', '>', needs.nowMs())
      .list();

    if (live.length === 0) {
      return null;
    }

    if (stop.how !== 'forced') {
      const untilMs = Math.max(...live.map((lease) => lease.untilMs));
      const until = new Date(untilMs).toISOString();

      // the whole text that a caller reads, whichever client it uses
      const message = `${imp.name} is kept awake until ${until}; release the lease, or use force`;

      return buildRefused('LEASED', message, { untilMs });
    }

    // a forced stop ends the leases in the commit that writes the new state
    return async (trx: Trx, stopped: WritableImp) => {
      await tables.removeFor(trx, stopped, 'imp_leases', {});
    };
  };

  return { name: 'leases', acquireLease, hooks: { beforeStop } } satisfies Feature &
    Record<string, unknown>;
};

interface LeaseNeeds {
  readonly imps: Pick<Imps, 'withImp' | 'writeImp'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly nowMs: () => number;
}
```

- `LeaseNeeds` lists all that the feature may reach: two calls on imps, a transaction, its tables
  and the time.
- `writeImp` returns the imp only when the core lets the write through. `putFor` takes that imp as
  proof, so the row can't be written after a refusal, such as for an imp that is moving.
- The transaction rolls back when its work returns a refusal.
- With `imp_leases: 'stays'`, no fork, move or backup brings the leases. A feature whose rows do
  travel gives the core a part, with a rule for each of the three.

To add the feature to impd, edit:

- its folder, which holds its migrations
- the feature list, which is the one shared file
- the folder of the same name in the API contract

Its lasting page is the `README.md` of its folder. The table types, the clients' types and the
contract's lists of procedures and error codes are generated.
[Features and wiring](./core/features-and-wiring.md#what-you-edit-to-add-a-feature) has the whole
list.

## The contract, as code

Every type that two parts share is declared once, in TypeScript files under
[`contract/`](./contract/). They compile with the repo's own type check, and the code on every page
uses them.

| Folder                                             | Holds                                                                                     | Owned by the pages in |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------- |
| [`contract/core/`](./contract/core/)               | what a feature or a service gets from the core, what it declares, and the four drivers    | `core/`               |
| [`contract/core/inside/`](./contract/core/inside/) | the core's own rules: the facts, the steps of a restore, turns, parking, grants of memory | `core/`               |
| [`contract/services/`](./contract/services/)       | each service's type and its needs                                                         | `services/`           |
| [`contract/api/`](./contract/api/)                 | what the API server hands to a procedure or a route, and what a part adds to an answer    | `public-api`          |

Start with [`core.ts`](./contract/core/core.ts) and [`feature.ts`](./contract/core/feature.ts). The
code moves into impd with the steps of the [plan](./plan.md), and each file goes from here when its
type exists there.

## What holds each boundary

A type holds the first nine, and most of the tenth. The types' own tests try each wrong change and
fail when one compiles.

| Boundary                                                             | Held by                                                                                                        | What that can't see                                            |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| A feature reaches only what it declares                              | the type of its needs                                                                                          | a needs type that asks for too much                            |
| Only the core writes an imp's state                                  | a type: a transaction runs no SQL, and a feature's handle has only its own tables                              | code inside the core                                           |
| No row about an imp after a refusal                                  | a type: the write needs the proof                                                                              | a proof used in a later transaction, which throws when it runs |
| A new field of an imp has a rule for each copy                       | a type: `FIELD_RULES` has a row for each field                                                                 | whether the rule is the right one                              |
| There is one way to create an imp                                    | a type: `createImp` is the only call, and a fork, move or restore must give it a copy that only the core makes | nothing known                                                  |
| Every claim is settled after a crash                                 | a type: no claim without its `recover`                                                                         | whether `recover` settles it well                              |
| Only its owner ends a claim, or drops the files that it keeps        | a type: a reader of an imp or of saved files never gets the token or the holder                                | a feature that opens another's name, which start-up refuses    |
| Nothing changes what a VM is made of while it boots                  | a type: size changes on a held imp only                                                                        | nothing known                                                  |
| A row that names an imp goes with the imp                            | a type: a table of the feature's own must say that such a row outlives the imp                                 | an imp ID under another name                                   |
| Nobody waits for one imp while holding another                       | a type for host memory; elsewhere a check that throws on the first nested wait, even for a free imp            | a queue that a feature builds for itself                       |
| Features never import each other, and the core imports none          | import lint, with a test that plants a forbidden import                                                        | two features joined in the feature list                        |
| Two features never own one table                                     | a check at each start, which the tests of the feature list run                                                 | nothing known                                                  |
| A hook can't hold impd up                                            | a limit of 10 seconds when it runs                                                                             | work that goes on after its signal                             |
| A read inside a transaction uses that transaction                    | a check that throws when it runs                                                                               | nothing known                                                  |
| A refusal is never dropped                                           | lint: an answer that may be a refusal must be used                                                             | an answer that is read and then ignored                        |
| A turn is short, and a hook changes nothing that a refusal must undo | nothing but review                                                                                             | all of it                                                      |

## How each claim is tested

No claim has passed its whole test yet. The last column says what has been proven, and by what.

| Claim of the target           | What runs                                                                                                                                                                                                                                                     | Proven so far                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The core knows no feature     | A move between two test daemons through the calls above. A daemon that starts with an empty feature list. A search of the core for feature names, those of its copy paths too.                                                                                | By a prototype of a cold move between two test daemons, on stand-in VMs. The imp and its checkpoint arrived whole. 95 single kills and 1,824 pairs of kills, on either host, each ended with one usable imp or one that waits. Lint shows that no core file imports a feature. Not covered: a sleeping imp, a real VM, ZFS, and a kill in the middle of a file or an abort. The search for feature names failed: the prototype named its copy paths after features, and its core still asked today's leases before a stop. The design has since renamed the paths, and leases use `beforeStop`. No code has run with either. |
| Changes survive a crash       | The restore's steps killed at each stored write and each driver call, once and twice, with a cancel at each point and with a boot that fails. Both hosts of a move, killed the same way. First on a model, then on the test daemon with both storage drivers. | By a prototype of the restore in impd: 11,057 trials on the test daemon with stand-ins for both storage drivers, and none ended wrong. On real Firecracker with real XFS, 19 kills with SIGKILL ended right. ZFS ran as a stand-in only, and no run cut the power. The mark that proves a swap came later, and has run on a model only, as have the sleep, the wake and a move that brings memory. The prototype of a cold move is in the row above.                                                                                                                                                                         |
| A feature stays in its folder | Three agents, each with one change to leases, and a list of the files that each touched.                                                                                                                                                                      | Failed twice by the letter. In each of two rounds, three agents changed a prototype of leases. In the second, none changed production code outside the feature's two folders. One of the two is the second folder that the target doesn't allow yet, two agents edited one shared docs page, and one agent a test of the core. The owner decides how to go on.                                                                                                                                                                                                                                                               |
| The public API is enough      | The controller and plugin sketches, type-checked against the published client.                                                                                                                                                                                | By the type check: both sketches compile against the contract on these pages. The published client doesn't have these calls yet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| A wake stays fast             | The old build and the new one, waking in turn, on one host with real Firecracker.                                                                                                                                                                             | Nothing: the host of the prototype was too noisy to compare two builds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Each step ships alone         | An upgrade from the release before, with a running, a sleeping and a stopped imp that have checkpoints.                                                                                                                                                       | Nothing yet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## What the core has because of moves

The prototype of a move needed these from the core, and nothing else in it did. Each is general in
form: the core knows that an imp was handed over, and not that it moved. The owner judges whether
that is too much for one feature.

1. A claim that nothing ends, after which the imp can only be removed. Moves alone uses it.
2. The change from one claim to another in the commit that hands the imp over. Moves alone uses it.
3. The path `same`, with its column of field rules, an export that needs a claim, and `narrowImp`.
   Moves alone uses it.
4. A hidden imp, which isn't here yet or isn't here any more. The helper imps of images use it too.
5. A create that brings a claim, so nobody can use the imp for a moment. The same helpers use it.
6. Files made with an ID, a time and an origin that another host gives. Restored backups use the
   time and the origin.

## Designer's calls and assumptions

- A feature gets handles on its own tables, never SQL. The builder checks this first on network
  policy, public exposure and the two commits of a move. When one of them needs a way round, reopen
  this design.
- The core refuses a nested wait when it runs, since no type can see it. The alternative, one closed
  list of changes that the core knows, would bring each new kind of work back to the core.
- Eight services pass the rule of two features. Find the users of each one on its page.
- The feature list joins two features in three places. Forks finds a checkpoint by name
  (`findCheckpoint`), a move gives a Tailscale name back before the other host takes it
  (`releaseName`), and public exposure opens listeners with the certificates of HTTPS
  (`openListeners`). [Features and wiring](./core/features-and-wiring.md) says what else may carry a
  link, and when to use which.

## Open questions

- The owner settles whether
  [what the core has because of moves](#what-the-core-has-because-of-moves) may stay there. Until
  then it does.
- The owner settles whether a feature may have two folders. Clients import the API contract without
  impd, so a feature's procedures sit in the contract's package, under the feature's name. The
  target allows one folder. Until it is settled, a change with no new procedure must stay in the one
  folder, and a change with one may touch both.

## The pages

Each page settles one question and owns its contracts, and the others link to it. Read `route` for
how today's code becomes this design, and `plan` for the order of the work.

| Page in `core/`                                            | The question it settles                                         |
| ---------------------------------------------------------- | --------------------------------------------------------------- |
| [`the-imp`](./core/the-imp.md)                             | What is an imp, and what does each kind of copy bring along?    |
| [`holding-an-imp`](./core/holding-an-imp.md)               | Who may touch an imp now, and who may touch it for days?        |
| [`life`](./core/life.md)                                   | How does each change of an imp's life finish after a crash?     |
| [`files-and-checkpoints`](./core/files-and-checkpoints.md) | What keeps a saved disk or memory, and what may remove it?      |
| [`host-memory`](./core/host-memory.md)                     | May this imp start, and who sleeps to make room?                |
| [`features-and-wiring`](./core/features-and-wiring.md)     | What does a feature declare, and how is it joined to the rest?  |
| [`start-and-stop`](./core/start-and-stop.md)               | In what order does impd start, recover and stop?                |
| [`drivers`](./core/drivers.md)                             | What does the core ask of Firecracker, storage and the network? |
| [`public-api`](./core/public-api.md)                       | What do clients, a controller and plugins see?                  |

| Page in `services/`                                      | The question it settles                                    |
| -------------------------------------------------------- | ---------------------------------------------------------- |
| [`access`](./services/access.md)                         | Who is calling, and may they do this?                      |
| [`guest-activity`](./services/guest-activity.md)         | What is each running guest doing, asked once for everyone? |
| [`host-identity`](./services/host-identity.md)           | Which host is this?                                        |
| [`images`](./services/images.md)                         | Which images are here, and what keeps each one?            |
| [`network-policy`](./services/network-policy.md)         | What may each guest reach?                                 |
| [`programs`](./services/programs.md)                     | How does a program start in a guest, with all it needs?    |
| [`secrets-and-grants`](./services/secrets-and-grants.md) | Which imp may use which credential?                        |
| [`wake-proxy`](./services/wake-proxy.md)                 | How does a request reach an imp by name, and wake it?      |

| Page in `features/`                                            | What it covers                                           |
| -------------------------------------------------------------- | -------------------------------------------------------- |
| [`backups`](./features/backups.md)                             | copies kept elsewhere, and restores                      |
| [`checkpoints`](./features/checkpoints.md)                     | saved disks of an imp, their limits, pins and restores   |
| [`commands`](./features/commands.md)                           | running a program in a guest, and copying files          |
| [`credential-broker`](./features/credential-broker.md)         | adding a credential to a request as it leaves            |
| [`dashboard`](./features/dashboard.md)                         | the web pages that impd serves                           |
| [`events-and-operations`](./features/events-and-operations.md) | what clients follow and wait for                         |
| [`forks`](./features/forks.md)                                 | new imps from a disk, a checkpoint or running memory     |
| [`guest-services`](./features/guest-services.md)               | programs a guest keeps running, and their addresses      |
| [`host-calls`](./features/host-calls.md)                       | what two hosts say to each other, and whom a host trusts |
| [`host-upkeep`](./features/host-upkeep.md)                     | host facts, clean-up, upgrades and database copies       |
| [`https`](./features/https.md)                                 | names and certificates on the operator's own domain      |
| [`idle-sleep`](./features/idle-sleep.md)                       | putting an unused imp to sleep                           |
| [`image-builds`](./features/image-builds.md)                   | images from a Dockerfile                                 |
| [`imps-api`](./features/imps-api.md)                           | creating, listing, changing and removing imps            |
| [`leases`](./features/leases.md)                               | keeping an imp awake for a caller                        |
| [`mcp`](./features/mcp.md)                                     | impz as tools for an agent                               |
| [`moves`](./features/moves.md)                                 | an imp going to another host                             |
| [`public-exposure`](./features/public-exposure.md)             | an imp on the public internet                            |
| [`sessions`](./features/sessions.md)                           | terminals that outlive a connection, and their logs      |
| [`sign-in`](./features/sign-in.md)                             | browser sessions, passkeys and OAuth clients             |
| [`ssh`](./features/ssh.md)                                     | SSH into an imp                                          |
| [`tailnet-names`](./features/tailnet-names.md)                 | a Tailscale name for each imp                            |
| [`telemetry`](./features/telemetry.md)                         | metrics, traces and samples                              |
| [`templates`](./features/templates.md)                         | an image made from an imp                                |
| [`tunnels`](./features/tunnels.md)                             | ports forwarded in either direction                      |
| [`watchdog`](./features/watchdog.md)                           | a guest that stopped answering                           |

Two sketches test the public API from beyond impd: a [controller](./outside/controller.md) and a
[plugin](./outside/plugin.md).

The pages in [`macos/`](./macos/README.md) and [`spikes/`](./spikes/) design impd for a Mac. The
redesign leaves room for them, and its plan doesn't build them. [`vm-runtime`](./vm-runtime.md) is
an older page that goes once its last part is behind the drivers.

On every page, "kept", "as now" and "today" mean impd as it is on `main`. The pages in
[`docs/architecture/`](../architecture/overview.md) describe that.
