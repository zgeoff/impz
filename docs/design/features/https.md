# HTTPS on your own domain

This page settles how impd gets a certificate for the operator's domain and serves imps and its API
under it.

With a domain and a DNS token set, `https://<label>.<domain>` reaches an imp on the tailnet and the
domain itself reaches the API and the dashboard. Plain HTTP gets a redirect and wakes nothing.
[Public exposure](./public-exposure.md) uses the same certificate for a second set of listeners.

```ts
export interface HttpsNeeds {
  // the feature asks the core for one thing: who holds the API's own label
  readonly imps: Pick<Imps, 'listImps'>;

  // the wake proxy service
  readonly listen: WakeProxy['listen'];
  readonly findLabel: WakeProxy['findLabel'];

  // drivers and adapters of this feature
  readonly dns: DnsProvider;
  readonly issue: (names: readonly string[], dns: DnsProvider) => Promise<Certificate>; // ACME
  readonly store: CertificateStore;
  readonly readTailnet: () => Promise<{ readonly address: string | null } | null>; // null: unknown
  readonly now: () => number;
}

export interface Https extends Feature {
  readonly domain: string;
  readonly readUrl: (label: string) => string | null; // null until a listener has a certificate

  // A set of listeners that always has the newest certificate. The caller gives its own rule for each
  // request, and closes the set.
  readonly openListeners: (set: ListenerSet) => { readonly close: () => Promise<void> };
  readonly readInfo: () => Promise<HttpsInfo>;
}

export interface ListenerSet {
  readonly readAddresses: () => Promise<readonly string[]>; // asked every 30 s
  readonly ports: { readonly https: number; readonly http: number };
  readonly redirectPort: number;
  readonly pick: (label: string | null, request: Request) => Promise<ProxyRoute>; // null: the API's host
  readonly mayRedirect: (label: string | null) => Promise<boolean>; // no gives a 404
}
```

## The tailnet's listeners

```ts
https.openListeners({
  readAddresses: async () => ['127.0.0.1', ...(await readTailnetAddress())],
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

- Listeners bind loopback and the tailnet address, and never every address of the host.
- One parser reads the `Host` header: a single label in front of the domain is an imp, and the API's
  host is the API. Everything else gets a 404. The redirect is built from the parsed label.
- When Tailscale gives no answer, the last address and its connections stay.
- A new certificate opens a second listener on the port, and then the old one ends when its
  connections do. An open WebSocket lives through a renewal.
- An address that can't be bound is tried again every 30 seconds.

## The API's own label

With `api.<domain>` as the API's host, an imp named `api` would never be reached. The core refuses
that name wherever an imp or a service gets one, in the check that keeps names unique. The
composition root gives the core the label from this feature's settings, as one of its reserved
names. `afterImps` looks once for an imp that had the name before the setting did, and ends the
start with an error that names it.

## The certificate

One certificate covers the domain and its wildcard. A pass runs at start and every 10 minutes:

1. Read the stored certificate. Serve it at once, even when it has expired.
2. Ask for a new one when there is none, a name is missing, it can't be read, or two thirds of its
   life are over.
3. Count the attempt as failed, on disk, before the first call. A crash then backs off too.
4. Write both TXT values, wait until every name server of the zone has them, and tell the CA.
5. Store key and chain in one file, so no crash leaves half a pair. Remove the TXT values.

- After a failure, wait 15 minutes, and then longer each time, up to 24 hours. The CA limits
  failures, so the time is kept on disk.
- Passes that overlap share one attempt.
- Files have mode 0600, in a folder with 0700. They are not in the database, so a copy of it has no
  key.

## DNS

```ts
// The driver of this feature. Public exposure gets the same one from the feature list.
export interface DnsProvider {
  readonly addTxt: (name: string, value: string) => Promise<TxtRecord>; // keeps other values
  readonly removeTxt: (record: TxtRecord) => Promise<void>;
  readonly waitForTxt: (name: string, values: readonly string[]) => Promise<void>;

  // each record carries its owner, and no call changes a record of another owner
  readonly setA: (name: string, address: string, owner: string) => Promise<void>;
  readonly listA: (domain: string, owner: string) => Promise<ReadonlyMap<string, string>>;
  readonly removeA: (name: string, owner: string) => Promise<void>;

  readonly checkToken: () => Promise<{ readonly isOk: boolean; readonly error: string | null }>;
}
```

The API's host and the wildcard point at the host's tailnet address. A pass every 30 seconds writes
a record only when it differs, and never lets the DNS service proxy it. The token is read from its
file at each call, so a replaced file works at once. No error or log line shows it.

## What an agent reads

```ts
export interface HttpsInfo {
  readonly domain: string;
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

It is a section of host info. Each error says what to change, such as the token's file or the
process that has the port. The next pass takes the change up, so no call asks for one. A failure
that repeats is logged once.

## What happens when

| In the middle of… | impd is killed                                                       | impd stops           | the token is refused      |
| ----------------- | -------------------------------------------------------------------- | -------------------- | ------------------------- |
| an order          | the attempt counts as failed; the next one clears its own TXT values | the order ends       | it fails, and waits       |
| a renewal's swap  | the next start serves the stored certificate                         | both listeners close | the old certificate stays |
| a pass over DNS   | the next pass compares again                                         | the pass ends        | `records` says so         |

A full disk fails the store of a new certificate. The old one is served on, and the attempt waits
like any other. The feature has no tables, no hooks and no stored operations. Turned off, it leaves
its files and its records as they are.

## Behaviour kept and changed

| Behaviour                                            | Here                                 | Test                                                                         |
| ---------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------- |
| an expired certificate is served while renewal fails | kept                                 | "it serves an expired certificate on disk at start while renewal fails"      |
| a crash in an attempt still backs off                | kept                                 | "it counts an attempt as failed while it runs, so a crash still backs off"   |
| a WebSocket lives through a new certificate          | kept                                 | "it keeps an open WebSocket up across a new certificate"                     |
| plain HTTP wakes nothing                             | kept                                 | "it wakes no imp for plain http on the domain"                               |
| a record that somebody else made stays               | kept                                 | "it never replaces an address record it did not make, and names it"          |
| a start is refused when an imp has the API's label   | kept                                 | the builder writes one in this folder                                        |
| the certificate's state is only in the log           | changed: host info has it            | the builder writes "it shows a failed renewal and its next try in host info" |
| TXT values of an order that was cut stay             | changed: the next order removes them | the builder writes "it removes the TXT values of an order that was cut"      |

## Where it strains

- DNS is a driver of two features. Neither owns the other's records, because each gives its own
  `owner`.

## Builder decides

- the ACME library, loaded only for the first order
- where the names of an order's TXT values are kept until they are removed

## Done when

- [ ] "it shows a failed renewal and its next try in host info" passes.
- [ ] "it removes the TXT values of an order that was cut" passes after a kill in the order.
- [ ] "it refuses an imp and a service with the API's label" passes for a create, a rename, a fork,
      a restore and a move.
- [ ] "it gives a second set of listeners the new certificate" passes.
- [ ] The listed tests that are kept pass against the new folder.
- [ ] Against a test CA and a test DNS server: a new domain gets a certificate, and `https://`
      answers.
