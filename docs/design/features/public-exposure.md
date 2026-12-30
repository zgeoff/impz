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
  readonly imps: Pick<Imps, 'readImp' | 'listImps' | 'writeImp' | 'followImps'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly events: Pick<Core['events'], 'append'>;
  readonly findLabel: WakeProxy['findLabel']; // the wake proxy's
  readonly openListeners: OpenListeners; // of HTTPS, which has the certificate
  readonly dns: PublicRecords; // the DNS driver
  readonly settings: ExposureSettings;
  readonly nowMs: () => number;
  readonly log: Log;
}

export interface ExposureSettings {
  readonly domain: string | null; // IMP_DOMAIN; null: this feature is off, and so is HTTPS
  readonly publicAddress: string | null; // IMP_PUBLIC_IP, for DNS; null: this feature is off

  // IMP_PUBLIC_HTTPS_PORT and IMP_PUBLIC_HTTP_PORT, which the operator publishes as 443 and 80
  readonly ports: { readonly https: number; readonly http: number };

  // every address of the host, since the public one may belong to a router in front of it
  readonly bindAddress: '0.0.0.0' | '127.0.0.1'; // loopback is for tests
}

type OpenListeners = (set: PublicListeners) => { readonly close: () => Promise<void> };

interface PublicListeners {
  readonly readAddresses: () => Promise<readonly string[]>;
  readonly ports: ExposureSettings['ports'];
  readonly redirectPort: number;
  readonly pick: (label: string | null, request: Request) => Promise<ProxyRoute>;
  readonly mayRedirect: (label: string | null) => Promise<boolean>;
}

interface PublicRecords {
  readonly setA: (name: string, address: string, owner: string) => Promise<void>;
  readonly listA: (domain: string, owner: string) => Promise<ReadonlyMap<string, string>>;
  readonly removeA: (name: string, owner: string) => Promise<void>;
}

export interface PublicExposure extends Feature, ApiPart {
  readonly part: StoredPart;

  // the imp's `exposure`: tailnet or public, and how a visitor proves who they are
  readonly impFields: ImpFields;

  // the public URL, once the imp is public
  readonly listAddresses: (imp: Imp) => Promise<readonly ImpAddress[]>;
}
```

## Expose and unexpose

```ts
const tables = deps.openTables<ExposureTables>({
  feature: 'public-exposure',
  own: {},
  perImp: { exposures: 'part' }, // the part's rules keep them out of every copy
});

// null takes the imp off the internet
const setExposure = async (id: ImpID, by: Check, next: Exposure | null) => {
  const done = await deps.transact(async (trx) => {
    const imp = await deps.imps.writeImp(trx, { id, by }, {}); // refuses a claimed imp

    if (isRefused(imp)) {
      return imp;
    }

    await tables.removeFor(trx, imp, 'exposures', {});

    if (next !== null) {
      await tables.putFor(trx, imp, 'exposures', next);
    }

    await deps.events.append(trx, {
      kind: 'exposed',
      impID: id,
      body: { auth: next?.auth ?? null },
    });

    return null;
  });

  if (isRefused(done)) {
    return done;
  }

  endRequests(id); // those that came in under the old credential

  return syncRecords(); // a failure is a warning in the answer: the row stands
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
const part = definePart<Exposure | null>({
  name: 'exposure',
  initial: null,
  parse: parseExposure,
  read: async (trx, id) => {
    const [row] = await tables.select(trx).from('exposures').where('impID', '=', id).list();

    return row === undefined ? null : { auth: row.auth, user: row.user, hash: row.hash };
  },
  write: async () => [], // no path carries it
  rules: { twin: 'drop', same: 'refuse', kept: 'drop' },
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
// in open(), when the feature is on
deps.openListeners({
  readAddresses: async () => [deps.settings.bindAddress],
  ports: deps.settings.ports,
  redirectPort: 443, // what the operator publishes
  mayRedirect: async (label) => (await findPublic(label)) !== null,
  pick,
});
```

```ts
// Never leaves impd: the wake proxy gives a public visitor whose "by" is refused the 404 page.
const NOT_PUBLIC = buildRefused('NOT_PUBLIC', 'this imp is not on the internet');

// null: no such imp, a service, or an imp that isn't public
const findPublic = async (label: string | null) => {
  const found = label === null ? null : await deps.findLabel(label);

  if (found === null || found.service !== null) {
    return null;
  }

  const imp = await deps.imps.readImp(found.id);
  const exposure = imp === null ? null : await readExposure(imp.id);

  return imp === null || exposure === null ? null : { found, imp, exposure };
};

const pick = async (label: string | null, request: Request): Promise<ProxyRoute> => {
  const target = await findPublic(label);

  if (target === null) {
    return { kind: 'answer', response: buildNoSitePage() }; // the same for "none" and "not public"
  }

  const { found, imp, exposure } = target;
  const no = checkCredential(exposure, request, imp.id); // 401 with a challenge, or 429

  if (no !== null) {
    return { kind: 'answer', response: no };
  }

  const slot = limits.takeSlot(imp.id);

  if (slot === null || (imp.state !== 'running' && !limits.tryWake(imp.id))) {
    slot?.release();

    return { kind: 'answer', response: buildLimitedPage() };
  }

  return {
    kind: 'imp',
    ...found, // by ID, so a new project can't send the visitor to another imp
    by: async (trx) => ((await isSameExposure(imp.id, exposure, trx)) ? null : NOT_PUBLIC),
    visitor: 'public',
    dropsAuthorization: exposure.auth !== 'none',
    keepsForwardedHost: false,
    until: readEnd(imp.id), // aborts in endRequests
    release: slot.release,
  };
};
```

Keep this order: public, credential, open slot, wake. A stranger never wakes an imp that asks for a
credential. `by` checks the exposure again after the wait for the imp, so an imp that was taken off
meanwhile stays asleep.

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

| Behaviour                               | Here                             | Test                                                                             |
| --------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------- |
| the caller is checked in the write      | kept                             | "#expose reads the caller first in the transaction that writes the exposure"     |
| a moving imp can't be exposed           | kept                             | "#expose refuses an imp a move marks between its read and its write"             |
| no wake without the token               | kept                             | "it wakes no token imp for a request without its token"                          |
| the credential isn't passed to the imp  | kept, but for `none`             | "it serves a token imp given its token, without passing the token on"            |
| "not public" looks like "no such imp"   | kept                             | "it answers an imp that does not exist on the public listener with the same 404" |
| `unexpose` answers with the whole imp   | kept                             | the builder writes "it answers an unexpose with the imp"                         |
| the exposure is four columns of the imp | changed: a table of this feature | the builder writes "it keeps an imp public across the migration"                 |

A change of the exposure ends the requests that came in under the old one, so that nobody on the
internet stays connected to an imp that was taken off it.

The migration takes the four columns out of the core's table, so it sits in the core's folder.

## Builder decides

- the words of the pages, which never name the imp, its port or an error
- how the limits are stored in memory; they start full after a restart

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/`.

- [ ] "it keeps an imp public across the migration" compares the old columns with the new rows.
- [x] A move or an expose gets through, never both, in either order:
      `#expose refuses an imp a move marks between its read and its write` and
      `#expose prevents a later move mark once the public exposure commits` in
      `platform/http/proxy/exposure-service.test.ts` and
      `it leaves the guest running when exposure commits while a move is checking its start` in
      `imp-ops/moves/create-set-move-start.test.ts`
- [ ] "it leaves an imp asleep that was taken off during the wait" passes.
- [ ] "it ends an open request when the imp is taken off" passes for HTTP and a WebSocket.
- [x] The answer of a fork and of a restore says that the copy is not public:
      `it forks %s privately, reports the exposure and leaves the pinned checkpoint on the source`
      in `imp-ops/checkpoints/checkpoint-service.test.ts` and
      `#restoreBackup says which imps were public, and leaves them off the internet` in
      `imp-ops/backup/backup-service.test.ts`
- [ ] "it never serves a service or the API" tries both names on the public imp listeners.
- [x] An expose is refused with no public address, and an imp can still be taken off:
      `#expose refuses when the host has a domain but no public IP` and
      `#unexpose takes the imp off the internet` in `platform/http/proxy/exposure-service.test.ts`
- [ ] "it answers 404 to a visitor whose imp was taken off during the wait" passes.
- [ ] The listed tests that are kept pass against the new folder.
- [x] On real Firecracker, `scripts/test-e2e.sh --only https` passes:
      `it serves a public imp on the public listener behind its token, wakes it only with the token, and no other imp there`
      in `services/daemon/e2e/journey-https.test.ts`
