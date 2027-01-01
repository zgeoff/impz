# An imp on the public internet

This page settles who may reach an imp from the internet, and what a stranger can cost the host.

`imps.expose` puts an imp at `https://<label>.<domain>` for anyone, behind a token, a password or
nothing. The credential is shown once. `imps.unexpose` takes the imp off again. Its services and
impd's API are never public.

```ts
interface ExposureTables {
  readonly own: Record<never, never>;
  readonly perImp: {
    readonly exposures: {
      readonly impID: ImpID;
      readonly auth: 'none' | 'token' | 'basic';
      readonly user: string | null; // only for basic
      readonly hash: string | null; // sha256 of the credential; null only for none
    };
  };
}

type Exposure = Omit<ExposureTables['perImp']['exposures'], 'impID'>;

export interface PublicExposureDeps {
  readonly transact: Core['transact'];
  readonly appendChange: (trx: Trx, id: ImpID, reason: 'exposed') => Promise<void>;
  readonly imps: Pick<Imps, 'readImp' | 'listImps' | 'writeImp' | 'followImps'>;
  readonly findKnownLabel: WakeProxy['findKnownLabel']; // reads no imp for a name it lacks

  // null: IMP_DOMAIN is not set, so this feature is off, and so is HTTPS
  readonly site: {
    readonly domain: string;
    readonly openListeners: OpenListeners; // of HTTPS, which has the certificate
    readonly dns: PublicDns; // the DNS driver
    readonly place: PublicPlace | null; // null: IMP_PUBLIC_IP is not set, so no imp is served
  } | null;
  readonly nowMs: () => number;
  readonly stopping: AbortSignal; // aborted once impd stops
}

interface PublicPlace {
  readonly address: string; // IMP_PUBLIC_IP, for DNS

  // IMP_PUBLIC_HTTPS_PORT and IMP_PUBLIC_HTTP_PORT, which the operator publishes as 443 and 80
  readonly ports: { readonly https: number; readonly http: number };
}

type OpenListeners = (set: PublicListeners) => { readonly close: () => Promise<void> };

interface PublicListeners {
  readonly readAddresses: () => Promise<readonly string[]>;
  readonly ports: PublicPlace['ports'];
  readonly routing: {
    readonly readRoute: (label: string | null, request: Request) => Promise<ProxyRoute>;
    readonly mayRedirect: (label: string | null) => Promise<boolean>;
    readonly redirectPort: number;
    readonly hint: string; // the words of the 404
  };
}

interface PublicDns {
  readonly setA: (name: string, address: string, owner: string) => Promise<void>;
  readonly listA: (domain: string, owner: string) => Promise<ReadonlyMap<string, string>>;
  readonly removeA: (name: string, owner: string) => Promise<void>;
}

export interface PublicExposure extends Feature, ApiPart {
  // the imp's `public`: how a visitor proves who they are, and why its DNS record is late
  readonly impFields: ImpFields;

  // the URL on the internet, of kind `public`; empty while the imp isn't public
  readonly listAddresses: (
    imp: Pick<Imp, 'id' | 'project' | 'name'>,
  ) => Promise<readonly ImpAddress[]>;
}
```

The rows sit in a store of their own, `createExposureStore`, which opens before the feature does. A
fork, a restore and a move ask it what an imp's exposure means for the copy.

## Expose and unexpose

```ts
// null takes the imp off the internet
const setExposure = async (call: Call, next: Exposure | null) => {
  const changed = await deps.transact(async (trx) => {
    const imp = await deps.imps.writeImp(trx, { id: call.impID, by: call.by }, {});

    if (isRefused(imp)) {
      return imp; // such as a claimed imp
    }

    await store.writeExposure(trx, imp, next); // removes the row, then writes the next one
    await deps.appendChange(trx, call.impID, 'exposed');

    return imp;
  });

  if (isRefused(changed)) {
    return changed;
  }

  requests.endRequests(call.impID); // those that came in under the old credential

  await records.syncRecords(); // keeps its own failure: the row stands

  return changed;
};
```

- Neither call wakes the imp or takes its turn. Both answer with their result, since no VM, disk or
  saved file changes.
- An imp without a row isn't public, and neither is one whose row can't be read.
- `imps.expose` and `imps.unexpose` are declared in this feature's `public.ts`, with the field of an
  imp, and join the `imps` group there.
- `expose` answers with the URL, the credential and any warning. `unexpose` answers with the whole
  imp, from `call.showImp`. When its DNS record can't be removed, host info has the error.
- When the feature is off, `expose` answers `PRECONDITION_FAILED` and names `IMP_DOMAIN` or
  `IMP_PUBLIC_IP`, whichever is missing. `unexpose` still works.

### When the imp is copied

```ts
export const exposureCopyPart = defineCopyPart('exposure', {
  twin: 'drop',
  same: 'refuse',
  kept: 'drop',
});
```

A fork and a restored backup aren't public, and their answers say what was left. A public imp
refuses to move, in the transaction that claims it, so nobody can expose it between the check and
the claim.

The table is a `'part'` and not a `'right'`, though a missing row allows less. A `'right'` can be
revoked from a claimed imp. That case doesn't come up here, because an imp that moves or is only
staged is never public.

## One request from the internet

The public imp listeners stand beside the API server's public listener and never serve its API:

```ts
// in open(), when the host has a public address
site.openListeners({
  // every address of the host, since the public one may belong to a router in front of it
  readAddresses: () => Promise.resolve(['0.0.0.0']),
  ports: place.ports,
  routing: {
    readRoute,
    mayRedirect: async (label) => (await findPublic(label)) !== null,
    redirectPort: 443, // what the operator publishes
    hint: 'No public imp here.',
  },
});
```

```ts
const NOT_HERE = { kind: 'none', hint: 'No public imp here.' }; // the same for "none" and "not public"

// The code gives the visitor the page for no such imp. The words never leave impd.
const NOT_PUBLIC = buildRefused('NOT_FOUND', 'The imp is not on the internet under this exposure.');

// null: no such imp, a service, or an imp that isn't public
const findPublic = async (label: string | null) => {
  const found = label === null ? null : deps.findKnownLabel(label);

  if (found === null || found.service !== null) {
    return null;
  }

  const imp = await deps.imps.readImp(found.id);
  const exposure = imp === null ? null : await store.readExposure(imp.id);

  return imp === null || exposure === null ? null : { found, imp, exposure };
};

const readRoute = async (label: string | null, request: Request): Promise<ProxyRoute> => {
  const target = await findPublic(label);

  if (target === null) {
    return NOT_HERE;
  }

  const { found, imp, exposure } = target;
  const no = checkCredential(exposure, request, imp.id); // "unauthorized" or "limited"

  if (no !== null) {
    return no;
  }

  const releaseSlot = limits.tryOpen(imp.id);

  if (releaseSlot === null || (imp.state !== 'running' && !limits.tryWake(imp.id))) {
    releaseSlot?.();

    return { kind: 'limited', detail: '…', retryAfterS: limits.readRetryS('wake') };
  }

  return {
    kind: 'imp',
    ...found, // by ID, so a new project can't send the visitor to another imp
    by: async (trx, now) =>
      found.isStill(now) && isSameExposure(await store.readExposure(imp.id, trx), exposure)
        ? null
        : NOT_PUBLIC,
    visitor: 'public',
    dropsAuthorization: exposure.auth !== 'none',
    keepsForwardedHost: false,
    until: visit.signal, // aborts in endRequests
    release: releaseSlot,
  };
};
```

Keep this order: public, credential, open slot, wake. A stranger never wakes an imp that asks for a
credential. `by` checks the exposure and the address again after the wait for the imp, so an imp
that was taken off or got another address meanwhile stays asleep.

| Limit, for each imp | Number                 | What it guards                            |
| ------------------- | ---------------------- | ----------------------------------------- |
| open requests       | 64                     | the host's sockets                        |
| wakes               | 10, then one every 6 s | the disk and the memory that a wake takes |
| wrong credentials   | 20, then one every 3 s | guessing                                  |

- The numbers are inherited. They count by imp and not by address, since a container network may
  give every visitor one address.
- A request with no credential gets the challenge and spends nothing. The right credential passes
  even when the limit for wrong ones is used up.
- User and secret are compared as digests.
- Plain HTTP for a public imp gets a redirect to port 443. It spends no limit and wakes nothing. For
  any other name, it gets the 404.

## Public DNS

Each public imp's name points at the host's public address. One pass compares the rows with the
records that carry this feature's owner, writes what is missing and removes the rest. It runs at
`open`, every 10 minutes as a loop, after each expose and unexpose, and when `followImps('shown')`
tells of a public imp that was removed or got another label. Passes run one at a time.

With no `IMP_PUBLIC_IP`, the pass still removes what impd made before, and the feature opens no
listener. Without `IMP_DOMAIN` it has no DNS to ask, so the records stay. The rows stay in both
cases, and the imps are public again when the setting returns.

## What an agent reads

- `imps.expose` answers with the URL, the credential and a `warning` when the record isn't written
  yet.
- After a change of project, the public address in the view of the imp says when its record is late.
- `readHostInfo` answers with the public address, how many imps are public, and for the records how
  many are live, the last error and the time of the next pass.
- A claimed imp refuses in its claim's words.

## What happens when

| In the middle of… | impd is killed                                | the imp is destroyed             | it is taken off the internet     | a move begins             |
| ----------------- | --------------------------------------------- | -------------------------------- | -------------------------------- | ------------------------- |
| expose            | the row is there or not; `open` syncs records | the write is refused             | the last commit wins             | one of the two is refused |
| a request's wait  | the connection drops                          | a 404                            | refused, and the imp isn't woken | the move is refused       |
| an open request   | it drops                                      | it ends with the imp's slot      | it ends                          | the move is refused       |
| a pass over DNS   | the next start compares again                 | the next pass removes the record | the next pass removes it         | the same                  |

A caller that loses the answer to `expose` has lost the credential too. Calling it again makes a new
one.

## Behaviour kept and changed

| Behaviour                               | Here                             | Test                                                                                            |
| --------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------- |
| the caller is checked in the write      | kept                             | "it checks the caller again before it exposes the imp"                                          |
| a moving imp can't be exposed           | kept                             | "it refuses to expose an imp that a move claims after the call read it"                         |
| no wake without the token               | kept                             | "it leaves an imp asleep for $visitor without its token"                                        |
| the credential isn't passed to the imp  | kept, but for `none`             | "it shows a fresh credential once, and stores only its hash"                                    |
| "not public" looks like "no such imp"   | kept                             | "it answers Host %s with the same 404, wakes nothing and names no imp while the imp is private" |
| `unexpose` answers with the whole imp   | kept                             | "it answers an unexpose with the imp"                                                           |
| the exposure is four columns of the imp | changed: a table of this feature | "it keeps an imp public across the migration"                                                   |

A change of the exposure ends the requests that came in under the old one, so that nobody on the
internet stays connected to an imp that was taken off it.

The migration takes the four columns out of the core's table, so it sits in the core's folder. When
the columns of an imp contradict each other, the migration changes nothing, and impd fails to start
with an error that names the imp.

## Builder decides

- the words of the pages, which never name the imp, its port or an error
- how the limits are stored in memory; they start full after a restart

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/`.

- [x] "it keeps an imp public across the migration" compares the old columns with the new rows:
      `it keeps an imp public across the migration` in
      `platform/db/migrations/migration-099-move-exposure-to-its-own-table.test.ts`
- [x] A move or an expose gets through, never both, in either order:
      `it refuses to expose an imp that a move claims after the call read it` and
      `it keeps an imp from moving that was made public while the move checked the other host` in
      `features/public-exposure/create-public-exposure.test.ts`
- [x] "it leaves an imp asleep that was taken off during the wait" passes:
      `it leaves an imp asleep, and answers 404, when it was taken off during the wait` in
      `features/public-exposure/create-public-exposure.test.ts`
- [x] "it ends an open request when the imp is taken off" passes for HTTP and a WebSocket:
      `it ends an open request when the imp is taken off` and
      `it ends an open WebSocket when the imp is taken off` in
      `features/public-exposure/create-public-exposure.test.ts`
- [x] The answer of a fork says that the copy is not public:
      `it forks $from without the exposure, the rows of a feature, the hold or the checkpoints of its source, which keeps them`
      in `features/forks/create-forks.test.ts`
- [x] The answer of a restore says that the copy is not public:
      `#restoreBackup says which imps were public, and leaves them off the internet` in
      `features/backups/create-backup-service.test.ts`
- [x] "it never serves a service or the API" tries both names on the public imp listeners:
      `it never serves a service or the API` in
      `features/public-exposure/create-public-exposure.test.ts`
- [x] An expose is refused with no public address, and an imp can still be taken off:
      `it refuses an expose on a host with %p, and still takes an imp off` in
      `features/public-exposure/create-public-exposure.test.ts`
- [x] "it answers 404 to a visitor whose imp was taken off during the wait" passes:
      `it leaves an imp asleep, and answers 404, when it was taken off during the wait` in
      `features/public-exposure/create-public-exposure.test.ts`
- [x] The listed tests that are kept pass against the new folder: those of the kept rows in
      [the table](#behaviour-kept-and-changed), in
      `features/public-exposure/create-public-exposure.test.ts`
- [x] On real Firecracker, `scripts/test-e2e.sh --only https` passes: both tests in
      `services/daemon/e2e/journey-https.test.ts`
