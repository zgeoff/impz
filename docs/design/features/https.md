# Finishing the HTTPS migration

Use the [HTTPS feature design](../../../services/daemon/src/features/https/DESIGN.md) for current
behaviour. This page specifies the shared service interfaces and the API changes for step 17.9.
Switch the transport and label lookup in [17.8b](../plan.md#17-the-other-folders-and-the-api).

```ts
export interface HttpsDeps {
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
  readonly routing: {
    readonly readRoute: (label: string | null, request: Request) => Promise<ProxyRoute>; // null: the API's host
    readonly mayRedirect: (label: string | null) => Promise<boolean>; // no gives a 404
    readonly redirectPort: number | null; // null: the one these listeners hold
    readonly hint: string; // the words of a 404
  };
}
```

`openListeners` is all that another feature takes: [public exposure](./public-exposure.md) opens a
second set of listeners with it.

## The tailnet's listeners

```ts
const openTailnetListeners = (settings: HttpsSettings) =>
  openListeners({
    readAddresses: async () => {
      const tailnet = await deps.readTailnet();

      if (tailnet === null) {
        return null; // Tailscale gave no answer
      }

      return tailnet.address === null ? ['127.0.0.1'] : ['127.0.0.1', tailnet.address];
    },
    ports: settings.ports,
    routing: {
      redirectPort: null,
      hint: `Use https://<imp>.${settings.domain}/.`,
      mayRedirect: async () => true,
      readRoute: async (label) => {
        if (label === null) {
          return { kind: 'api' };
        }

        const found = await deps.findLabel(label);

        return found === null
          ? { kind: 'none', hint: `There is no imp named ${label}.` }
          : {
              ...found,
              kind: 'imp',
              visitor: 'tailnet',
              dropsAuthorization: false,
              keepsForwardedHost: false,
            };
      },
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

Keep the
[certificate and retry state](../../../services/daemon/src/features/https/DESIGN.md#certificates-and-dns)
across the listener migration. Start the first renewal pass without holding up startup. Share one
attempt when passes overlap. Report the saved backoff in the host info described below.

Keep the propagation gate for the domain and wildcard challenges. When they share a TXT name, wait
for both values on every nameserver in the zone before asking the CA to validate either challenge.

## DNS

```ts
// The driver, made once from IMP_DNS_PROVIDER and the token's file. Public exposure is given the same
// one, and names the three address calls in its own deps.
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

Use the owner `https` for the tailnet records when the shared provider takes over. Give public
exposure a distinct owner. The tailnet pass runs every 30 seconds. It writes an unproxied record
only when the value differs and leaves existing records alone when there is no tailnet address.
Error and log messages never show the token.

## What an agent reads

The feature declares `readHostInfo`, with the answer below, and `listAddresses`, of kind `https`:
the URL of the imp and of each of its services, and nothing while no certificate is served. Public
exposure gives the URL of an imp on the internet, on the same domain, of kind `public`.

```ts
export interface HttpsInfo {
  readonly domain: string;
  readonly apiHost: string;
  readonly certificate: {
    readonly expiresAt: Date | null;
    readonly lastError: string | null;
    readonly nextTryAt: Date | null; // null: none is needed, one is running, or the next pass tries
  };
  readonly records: { readonly isOk: boolean; readonly error: string | null } | null; // null: no pass yet

  // null: the token comes from the settings, not from a file
  readonly dnsToken: {
    readonly isOk: boolean;
    readonly error: string | null;
    readonly at: Date;
  } | null;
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

| Behaviour                                            | Here                      | Test                                                                       |
| ---------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------- |
| an expired certificate is served while renewal fails | kept                      | "it serves an expired certificate on disk at start while renewal fails"    |
| a crash in an attempt still backs off                | kept                      | "it counts an attempt as failed while it runs, so a crash still backs off" |
| a WebSocket lives through a new certificate          | kept                      | "it keeps an open WebSocket up across a new certificate"                   |
| plain HTTP wakes nothing                             | kept                      | "it wakes no imp for plain http on the domain"                             |
| a record that somebody else made stays               | kept                      | "it never replaces an address record it did not make, and names it"        |
| a start is refused when an imp has the API's label   | kept                      | "it refuses to start when $holder has the API label"                       |
| the certificate's state is only in the log           | changed: host info has it | "it shows a failed renewal and its next try in host info"                  |
| the next Cloudflare order removes saved TXT values   | kept                      | "it removes the TXT values of an order that was cut"                       |

## Builder decides

- the ACME library, loaded only for the first order
- the names of the files, which move as they are

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/`.

- [x] "it shows a failed renewal and its next try in host info" passes: that test in
      `features/https/wire-https-service.test.ts`
- [x] "it removes the TXT values of an order that was cut" passes after a kill in the order: that
      test in `features/https/acme/create-acme-issuer.test.ts`, which kills the process with
      `SIGKILL` after its DNS value is made
- [x] "it refuses an imp and a service with the API's label" passes for a create, a new project, a
      fork, a restore and a move: `it refuses an imp named like the API host’s first label` in
      `surface/create-app.test.ts` and `it refuses to publish a service under the API label` in
      `features/guest-services/create-service-api.test.ts` for a create,
      `it refuses to change project when the result holds the API label $label` and
      `it refuses a fork whose copy holds the API label $label` in
      `impd/start-impd-listeners.test.ts`,
      `#restoreBackup refuses the API label %s before restoring any imp` in
      `features/backups/create-backup-service.test.ts`, and
      `it keeps an imp on its host when the target serves its API at the label %s` in
      `features/moves/create-move-calls.test.ts`
- [x] A second set of listeners gets the new certificate:
      `it gives a second set of listeners the new certificate` in
      `features/https/https-service.test.ts`
- [x] The other listed tests that are kept pass against the new folder:
      `it serves an expired certificate on disk at start while renewal fails` in
      `features/https/https-service.test.ts`,
      `it counts an attempt as failed while it runs, so a crash still backs off` in
      `features/https/acme/cert-manager.test.ts`,
      `it never replaces an address record it did not make, and names it` in
      `features/https/dns/create-cloudflare-provider.test.ts`, and
      `it wakes no imp for plain http on the domain` and
      `it keeps an open WebSocket up across a new certificate` in
      `features/https/https-listeners.test.ts`
- [x] A start is refused when an imp has the API's label:
      `it refuses to start when $holder has the API label` in `impd/start-impd-listeners.test.ts`
- [x] On real Firecracker, against a test CA and a test DNS server,
      `scripts/test-e2e.sh --only https` passes: both tests in
      `services/daemon/e2e/journey-https.test.ts`
