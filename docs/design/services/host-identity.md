# Which host this is, and which hosts it trusts

A host has one ID and one signing key for life, and a list of other hosts whose keys an operator
pinned. This service keeps the three. It decides nothing about an imp, and trusts no host for its
address.

The ID has four users: [access](./access.md) and [`features/sign-in`](../features/sign-in.md) name
it as the issuer of each caller, [`features/tailnet-names`](../features/tailnet-names.md) marks its
entries with it, and [`features/moves`](../features/moves.md) sends it. Only moves uses the key and
the trust list today.

## Signing a call, and checking one

```ts
// in moves, on the host that sends
const signature = needs.host.sign(buildSignatureBase(request)); // made by this host's key

// in moves, on the host that receives, in the transaction of the write that was asked for
const peer = await needs.host.findTrusted(claim.issuer, trx);

if (peer === null || !isSignedBy(peer.key, message)) {
  return buildRefused('UNTRUSTED_HOST', 'this host does not trust the sender');
}

await tables.put(trx, 'peer_nonces', nonce); // moves' own table
```

## The contract

```ts
// services/host-identity

export interface TrustedHost {
  readonly name: string;
  readonly issuer: string; // host:<id>
  readonly key: HostKey; // Ed25519, public half
  readonly url: string | null; // where a move to it goes

  // whether imps that come from it keep their grants
  readonly isGrantsKept: boolean;
}

export type Trust = 'trusted' | 'unknown' | 'other-key';

export interface HostIdentity {
  readonly hostID: string; // 32 hex digits
  readonly issuer: string; // host:<hostID>
  readonly publicKey: HostKey;
  readonly sign: (message: Uint8Array) => Uint8Array;
  // The same name, issuer, key and URL again changes only isGrantsKept.
  readonly trustHost: (host: TrustedHost, by: HostCheck) => Promise<TrustedHost | Refused>;
  readonly untrustHost: (name: string, by: HostCheck) => Promise<Refused | null>;
  // Both read the rows each time. Nobody keeps an answer across a wait.
  readonly listTrusted: (trx?: Trx) => Promise<readonly TrustedHost[]>;
  readonly findTrusted: (issuer: string, trx?: Trx) => Promise<TrustedHost | null>;
  // for a caller that may not list the hosts
  readonly checkTrust: (issuer: string, thumbprint: string) => Promise<Trust>;
  // aborts when trust in this issuer ends
  readonly readTrustEnd: (issuer: string) => Stop;
}

type HostCheck = (trx: Trx) => Promise<Refused | null>;

export interface HostIdentityNeeds {
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly files: DurableFiles; // adapter: the data folder
}
```

It has one table of its own, `trusted_issuers`, and two files in the data folder:
`tailnet-names/host-id` and `identity/host-key.pem`. Neither file is in the database, so a copy of
the database never makes a second host with this one's identity.

`HostFacts`, which say whether memory can wake here, are the core's. See
[drivers](../core/drivers.md).

## Rules

- The ID never changes. It is half of every owner stored on an imp, so a new one would leave each
  imp without its owner.
- The ID isn't Tailscale's node ID, which changes when a node registers again.
- Start-up makes the ID and the key before it opens the database. It writes each whole or not at
  all, and closes the key's mode on every start.
- An ID that isn't 32 hex digits, or a key of another type, stops the start with the file's path.
  impd never replaces either.
- Trust is a pinned key. An address, a name in DNS or a place on the tailnet gives none.
- A trusted name, key or URL never changes in place: the answer is `CONFLICT`. An operator removes
  the host and trusts it again.
- A key belongs to one issuer. This host's own key and issuer are refused.
- A stored row that can't be read trusts nobody. It still blocks its name and issuer, so nobody
  takes its place by accident.
- Each check of a peer reads the row in the transaction of the write, so trust that ended during a
  call counts.
- The host key signs calls between hosts and nothing else. An imp's identity tokens and the SSH
  server have keys of their own.

## Signed calls belong to moves

Moves owns the format of a signed request, the check of its body and its age, the table of used
nonces, and the call to a peer that accepts only a signed answer. Only moves uses them, and a
service needs two features. When a second feature must call another host, those files move here
together, with no change to what is sent.

## What can arrive in the middle

| Event                                        | What happens                                                                |
| -------------------------------------------- | --------------------------------------------------------------------------- |
| impd killed while it makes the ID or the key | the next start finds a whole file or none, and makes the missing one        |
| impd killed while trust changes              | one row, so it is there or not                                              |
| trust ends during a call from that host      | the next read of the row refuses it, and `readTrustEnd` aborts what is open |
| two operators trust the same name            | one row; the second answer is the same host, or `CONFLICT`                  |
| `isGrantsKept` changes while an imp arrives  | moves reads it again in the commit that ends its claim                      |
| the data folder comes from another host      | the ID and the key come along: the operator must not run both               |

## Today's behaviour

| Behaviour                                     | Here                             | Held by                                                                                         |
| --------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------- |
| the same ID after a restart                   | kept                             | `it reads back the same ID on a later call`                                                     |
| a cut write of the key leaves none            | kept                             | `it leaves no key file when the write of the key is cut off, and the next start makes one`      |
| a file that holds no ID stops the start       | changed                          | the builder writes one                                                                          |
| a wrong key type stops the start              | kept                             | `it fails the start for a file that holds an EC key, and names the file`                        |
| a pinned key never changes in place           | kept                             | `#trust refuses another key under a trusted name with CONFLICT, and keeps the first`            |
| an unreadable row blocks its name             | kept                             | `#trust refuses a name whose stored keys cannot be read with CONFLICT, and lists no row for it` |
| a caller who may move one imp can check trust | kept                             | `#checkTrust answers a token that may move one imp and may not list the host`                   |
| other parts read `trusted_issuers` themselves | dropped: they call `findTrusted` | the type of the table's handle                                                                  |

## What holds each boundary

| Boundary                                   | Held by                                                   | What that can't see             |
| ------------------------------------------ | --------------------------------------------------------- | ------------------------------- |
| nobody else reads or writes the trust rows | a type: only this service opens the table                 | nothing known                   |
| the private key stays here                 | a type: `sign` takes a message, and no call gives the key | code that reads the file itself |
| the service imports no other               | import lint                                               | nothing known                   |

## Builder decides

- how the files are written whole, with the helper that secrets use
- how the abort signals are kept
- the words of each refusal

## Designer's calls

- The ID file keeps its path in `tailnet-names/`, though that feature no longer owns it. Moving it
  risks every stored owner and gains a tidier folder.
- `hosts.*` procedures are served by this service. Turned down: serving them from moves, which would
  then own trust that the controller will want.
- The type of a caller's check is written here again, one line, so that no service imports another.

## Open questions

- The owner settles what a peer may finish once trust in it ends. The design ends all of it at once:
  moves passes `readTrustEnd` to each stream. The other choice lets a stream that has started run to
  its end.

## Build steps

1. Move the ID, the key and the trust list into `services/host-identity`, changing nothing. Leave
   the signature code with moves.
2. Open the table through `openTables`, and point moves at `findTrusted` and `readTrustEnd`.
3. Check the ID when it is read, and write it whole.

## Done when

- [ ] `it makes the ID and the key once, and reads both back after a restart`
- [ ] `it leaves a whole ID or none when impd is killed during the first start`
- [ ] `it stops the start for an ID it can't read, and names the file`
- [ ] `it refuses a peer whose trust ended after its call began`
- [ ] `it aborts the trust signal of an untrusted issuer, and no other`
- [ ] `it refuses a second issuer for one key`
- [ ] `it gives a daemon started from a database copy an ID of its own`
