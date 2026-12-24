# HTTPS on your own domain

This page settles how impd gets a certificate for the operator's domain and serves imps and its API
under it.

With a domain and a DNS token set, `https://<label>.<domain>` reaches an imp on the tailnet, and the
domain itself reaches the API and the dashboard. Plain HTTP gets a redirect and wakes nothing.

```ts
export interface HttpsNeeds {
  readonly imps: Pick<Imps, 'listImps'>; // who holds the API's own label

  // the wake proxy service
  readonly listen: WakeProxy['listen'];
  readonly findLabel: WakeProxy['findLabel'];

  // drivers and adapters of this feature
  readonly dns: DnsProvider;
  readonly issue: (names: readonly string[], dns: DnsProvider) => Promise<Certificate>; // ACME
  readonly store: CertificateStore;
  readonly readTailnet: () => Promise<{ readonly address: string | null } | null>; // null: unknown

  readonly settings: HttpsSettings | null; // null: no IMP_DOMAIN, so the feature is off
  readonly nowMs: () => number;
  readonly log: Log;
}

export interface HttpsSettings {
  readonly domain: string; // IMP_DOMAIN
  readonly apiHost: string; // IMP_API_HOST: the domain unless set, or one label below it
  readonly ports: { readonly https: number; readonly http: number }; // IMP_HTTPS_PORT, IMP_HTTP_PORT
}

// files in a folder with mode 0700
export interface CertificateStore {
  readonly read: () => Promise<Certificate | null>; // null: none, or one that can't be read
  readonly write: (certificate: Certificate) => Promise<void>; // key and chain in one file
  readonly readAttempts: () => Promise<Attempts>;
  readonly writeAttempts: (attempts: Attempts) => Promise<void>;
}

export interface Attempts {
  readonly failures: number; // counted before the first call to the CA, and 0 after a success
  readonly nextTryAtMs: number | null;
  readonly pendingTxt: readonly TxtRecord[]; // what an order has written, to be removed
}

export interface Https extends Feature, ApiPart {
  // A set of listeners that always has the newest certificate. The caller gives its own rule for each
  // request, and closes the set. Throws when the feature is off.
  readonly openListeners: (set: ListenerSet) => { readonly close: () => Promise<void> };
}

export interface ListenerSet {
  readonly readAddresses: () => Promise<readonly string[] | null>; // every 30 s; null: keep the last
  readonly ports: { readonly https: number; readonly http: number };
  readonly redirectPort: number;
  readonly pick: (label: string | null, request: Request) => Promise<ProxyRoute>; // null: the API's host
  readonly mayRedirect: (label: string | null) => Promise<boolean>; // no gives a 404
}
```

`openListeners` is all that another feature takes: [public exposure](./public-exposure.md) opens a
second set of listeners with it.

## The tailnet's listeners

```ts
const openTailnetListeners = (settings: HttpsSettings) =>
  openListeners({
    readAddresses: async () => {
      const tailnet = await needs.readTailnet();

      if (tailnet === null) {
        return null; // Tailscale gave no answer
      }

      return tailnet.address === null ? ['127.0.0.1'] : ['127.0.0.1', tailnet.address];
    },
    ports: settings.ports,
    redirectPort: settings.ports.https,
    mayRedirect: async () => true,
    pick: async (label) => {
      if (label === null) {
        return { kind: 'api' };
      }

      const found = await needs.findLabel(label);

      return found === null
        ? { kind: 'answer', response: buildNoImpPage(label) }
        : {
            kind: 'imp',
            ...found,
            by: 'impd',
            visitor: 'tailnet',
            dropsAuthorization: false,
            keepsForwardedHost: false,
          };
    },
  });
```

- These listeners bind loopback and the tailnet address, and never every address of the host.
- One parser reads the `Host` header: `IMP_API_HOST` is the API, and any other single label in front
  of the domain is an imp. Everything else gets a 404. The redirect is built from the parsed label.
- When `readAddresses` answers `null`, the listeners and their connections stay as they are.
- A new certificate opens a second listener on the port, and then the old one ends when its
  connections do. An open WebSocket lives through a renewal.
- Until there is a certificate, only plain HTTP is open, with its redirect.
- impd tries an address that it can't bind again every 30 seconds.

## The API's own label

With `IMP_API_HOST=dash.imp.example.com`, an imp named `dash` would never be reached. The core
refuses that name wherever an imp or a service gets one, in the check that keeps names unique. The
composition root gives the core the label from this feature's settings, as one of its
`reservedLabels`. `afterImps` looks once for an imp that had the name before the setting was made.
When it finds one, the start ends with an error that names the imp.

## The certificate

One certificate covers the domain and its wildcard. A pass runs at start and every 10 minutes:

1. Read the stored certificate. Serve it at once, even when it has expired.
2. Ask for a new one when there is none, a name is missing, it can't be read, or two thirds of its
   life are over.
3. Remove the TXT values that a cut order left in `pendingTxt`. Then count the attempt as failed,
   with `writeAttempts`, before the first call, so that a crash backs off too.
4. Store both TXT values in `pendingTxt`, write them, wait until every name server of the zone has
   them, and tell the CA.
5. Store key and chain in one file, so no crash leaves half a pair. Remove the TXT values, and then
   empty `pendingTxt`.

- After a failure, wait 15 minutes, and then longer each time, up to 24 hours. The time is kept on
  disk, because the CA limits failures.
- Passes that overlap share one attempt. The pass is a loop of the feature, and `open` runs the
  first one without holding up the start.
- Files have mode 0600. They aren't in the database, so a copy of the database has no key.

## DNS

```ts
// The driver, made once from IMP_DNS_PROVIDER and the token's file. Public exposure is given the same
// one, and names the three address calls in its own needs.
export interface TxtRecord {
  readonly name: string;
  readonly value: string;
}

export interface DnsProvider {
  readonly addTxt: (record: TxtRecord) => Promise<void>; // keeps other values of the name
  readonly removeTxt: (record: TxtRecord) => Promise<void>; // one that is gone is no error
  readonly waitForTxt: (name: string, values: readonly string[]) => Promise<void>;

  // each record carries its owner, and no call changes a record of another owner
  readonly setA: (name: string, address: string, owner: string) => Promise<void>;
  readonly listA: (domain: string, owner: string) => Promise<ReadonlyMap<string, string>>;
  readonly removeA: (name: string, owner: string) => Promise<void>;

  readonly checkToken: () => Promise<{ readonly isOk: boolean; readonly error: string | null }>;
}
```

The API's host and the wildcard point at the host's tailnet address, with the owner `https`. Public
exposure has an owner of its own, so neither pass touches the other's records. The pass runs every
30 seconds, writes a record only when it differs, and never lets the DNS service proxy it. With no
tailnet address it writes nothing and leaves what is there. The token is read from its file at each
call, so a replaced file works at once. No error or log line shows the token.

## What an agent reads

The feature declares `readHostInfo`, with the answer below, and `listAddresses`, of kind `https`:
the URL of the imp and of each of its services, and nothing while no certificate is served. No other
part gives an HTTPS URL on this domain.

```ts
export interface HttpsInfo {
  readonly domain: string;
  readonly apiHost: string;
  readonly certificate: {
    readonly expiresAtMs: number | null;
    readonly lastError: string | null;
    readonly nextTryAtMs: number | null;
  };
  readonly records: { readonly isOk: boolean; readonly error: string | null } | null; // null: no pass yet
  readonly dnsToken: { readonly isOk: boolean; readonly error: string | null };
  readonly notListening: readonly { readonly address: string; readonly error: string }[];
}
```

Each error says what to change, such as the token's file or the process that has the port. The next
pass picks up the change, so there is no call to start a pass. A failure that repeats is logged
once.

## What happens when

| In the middle of… | impd is killed                                                    | impd stops           | the token is refused      |
| ----------------- | ----------------------------------------------------------------- | -------------------- | ------------------------- |
| an order          | the attempt counts as failed; the next one removes its TXT values | the order ends       | it fails, and waits       |
| a renewal's swap  | the next start serves the stored certificate                      | both listeners close | the old certificate stays |
| a pass over DNS   | the next pass compares again                                      | the pass ends        | `records` says so         |

When the disk is full, a new certificate can't be stored. The old one is still served, and the next
attempt waits as after any failure. The feature has no tables, hooks, stored operations or
procedures. When it is off, it opens no listener, runs no pass, and leaves its files and its records
as they are.

## Behaviour kept and changed

| Behaviour                                            | Here                                 | Test                                                                         |
| ---------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------- |
| an expired certificate is served while renewal fails | kept                                 | "it serves an expired certificate on disk at start while renewal fails"      |
| a crash in an attempt still backs off                | kept                                 | "it counts an attempt as failed while it runs, so a crash still backs off"   |
| a WebSocket lives through a new certificate          | kept                                 | "it keeps an open WebSocket up across a new certificate"                     |
| plain HTTP wakes nothing                             | kept                                 | "it wakes no imp for plain http on the domain"                               |
| a record that somebody else made stays               | kept                                 | "it never replaces an address record it did not make, and names it"          |
| a start is refused when an imp has the API's label   | kept                                 | the builder writes "it refuses to start when an imp has the API's label"     |
| the certificate's state is only in the log           | changed: host info has it            | the builder writes "it shows a failed renewal and its next try in host info" |
| TXT values of an order that was cut stay             | changed: the next order removes them | the builder writes "it removes the TXT values of an order that was cut"      |

## Builder decides

- the ACME library, loaded only for the first order
- the names of the files, which move as they are

## Done when

- [ ] "it shows a failed renewal and its next try in host info" passes.
- [ ] "it removes the TXT values of an order that was cut" passes after a kill in the order.
- [ ] "it refuses an imp and a service with the API's label" passes for a create, a new project, a
      fork, a restore and a move.
- [ ] "it gives a second set of listeners the new certificate" passes.
- [ ] The listed tests that are kept pass against the new folder.
- [ ] "it refuses to start when an imp has the API's label" passes.
- [ ] On real Firecracker, against a test CA and a test DNS server,
      `scripts/test-e2e.sh --only https` passes, with "it gets a wildcard certificate from Pebble,
      serves and wakes imps at https://<name>.<domain>, and redirects plain http there".
