# What two hosts say to each other, and whom a host trusts

[Moves](./moves.md) is the only feature that calls other hosts. This page is a part of it. It covers
what each call carries, how a host proves who it is, and how an operator says which hosts to trust.
There is one form of each call. Keep moves off until
[every host runs the release](../route.md#one-release) that has it.

## Calls between hosts

Each is a `POST` of JSON to `/move/<name>` at the peer's URL. The index and the files are `GET`
reads of `/move/set/index` and `/move/set/blob/<digest>`, with a range.

```ts
export interface PeerCalls {
  // asked before anything stops; stores nothing
  readonly check: { readonly ask: MoveAsk; readonly answer: CheckAnswer };

  // the same ticket again answers the same
  readonly open: {
    readonly ask: MoveAsk & { readonly ticket: string; readonly impID: ImpID };
    readonly answer: Heard;
  };
  readonly accept: { readonly ask: TicketAsk; readonly answer: AcceptAnswer };
  readonly done: {
    readonly ask: TicketAsk & { readonly left: readonly Left[] };
    readonly answer: Heard;
  };

  // the target gives up, which it may do until its first accept
  readonly drop: {
    readonly ask: TicketAsk & { readonly why: OperationError };
    readonly answer: Heard;
  };
}

interface TicketAsk {
  readonly ticket: string;
}

interface Heard {
  readonly kind: 'heard';
}

interface MoveAsk {
  readonly wanted: WantedName;

  // what the disks measure now; each fetch takes its own room later
  readonly bytes: number;
}

interface CheckAnswer {
  readonly facts: HostFacts;
}

export type AcceptAnswer =
  // the second export, as ImpCopy.toJson() gave it
  | { readonly kind: 'moved'; readonly rights: Json }
  | { readonly kind: 'aborted'; readonly why: OperationError }
  // nothing is decided: ask again
  | { readonly kind: 'not-yet' };

// the source's index, which /move/set/index answers as signed JSON
export interface MoveIndex {
  readonly copy: Json;
  readonly start: 'stopped' | 'sleeping';

  // oldest first, and the imp's own disk last
  readonly files: readonly MovedFiles[];

  // what the memory has open, sent only when it is asked for
  readonly systemDrive: { readonly digest: string; readonly bytes: number } | null;
}

export type MovedFiles = Pick<
  SavedFiles,
  'id' | 'kind' | 'origin' | 'wasPending' | 'diskBytes' | 'createdAtMs' | 'digest' | 'memory'
> & {
  // Every disk goes as the blocks that differ from the file set before it, on XFS and on ZFS. The
  // source signs a blob's digest before it sends the first byte, and a cut read goes on at the byte
  // it reached. A `zfs send` allows neither.
  readonly blobs: readonly { readonly digest: string; readonly bytes: number }[];
};

export type CallPeer = <Name extends keyof PeerCalls>(
  peer: TrustedHost,
  call: Name,
  ask: PeerCalls[Name]['ask'],
  signal: Stop,
) => Promise<PeerCalls[Name]['answer'] | Refused>;
```

- Each call and each answer is signed with the host's key. An answer counts only for the request
  that it signs. A refusal is a signed answer too.
- A call is refused when it is older than 60 s or more than 5 s ahead. Its nonce is stored in the
  transaction of the write that it asks for, and kept for 70 s.
- Trust is read again in that transaction, and the caller must be the peer on the ticket. The source
  serves a ticket's files to that peer alone, and only in `offered`.
- A call goes to a literal tailnet address, checked at each dial, and follows no redirect. A call
  has 10 minutes, and a file read ends after 60 s without a byte. A body is 5 MiB at most, and an
  answer 16 MiB.
- A `drop` in `preparing` or `offered` aborts the ticket. In `moved` it is refused with `CONFLICT`,
  and changes nothing.
- For a missing ticket the source answers a signed `NO_TICKET`, and the target goes on waiting. A
  source that lost its database would answer the same, and then the target has the only copy.
- The target fetches from the URL that it pinned for the source. When it has none, `check` is
  refused with `PEER_UNREACHABLE`, and the message says to trust the source again with a URL.
- A host that has no `check` answers 404, and the source refuses with `PEER_UNREACHABLE` before it
  touches the imp.

## Trust

Trust is a pinned key. An address, a name in DNS or a place on the tailnet gives none.

```ts
export interface TrustedHost {
  readonly name: string;
  readonly issuer: string; // host:<id>
  readonly key: Json; // the public half, an Ed25519 JWK
  readonly url: string | null; // where it is called; a move either way needs it

  // whether imps that come from it keep their grants
  readonly isGrantsKept: boolean;
}

export interface HostSigner {
  readonly publicKey: Json;
  readonly thumbprint: string;
  readonly sign: (message: Uint8Array) => Uint8Array;
}

// for the calls above; no other part gets them
interface Trust {
  // reads the row each time, and nobody keeps the answer across a wait
  readonly readTrusted: (issuer: string, trx?: Trx) => Promise<TrustedHost | null>;

  // aborts when trust in this issuer ends
  readonly readTrustEnd: (issuer: string) => Stop;
}
```

| Procedure           | Who may          | Does                                                                     |
| ------------------- | ---------------- | ------------------------------------------------------------------------ |
| `hosts.readKey`     | any reader       | gives this host's issuer, public key and thumbprint                      |
| `hosts.checkTrust`  | any reader       | says `trusted`, `unknown` or `other-key` for an issuer and a thumbprint  |
| `hosts.listTrusted` | reads the host   | lists the trusted hosts                                                  |
| `hosts.trust`       | manages the host | pins a key; the same name, key and URL again changes only `isGrantsKept` |
| `hosts.untrust`     | manages the host | ends the trust, and every read that is open to that host                 |

- The key is in `identity/host-key.pem` of the data folder. The composition root reads it, or makes
  it, before it opens the database. It writes the file whole or not at all, and lets only impd's
  user read it, again on every start. A file with another type of key stops the start, with its
  path.
- The key isn't in the database, and no call gives the private half. It signs calls between hosts
  and nothing else.
- A trusted name, key or URL never changes in place: the answer is `CONFLICT`. An operator removes
  the host and trusts it again.
- A key belongs to one issuer. This host's own key and issuer are refused.
- A stored row that can't be read trusts nobody. It still blocks its name and issuer, so nobody
  takes its place by accident.

## Behaviour kept and changed

| Behaviour                                                                 |                                                              | Held by the test                                        |
| ------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------- |
| A trusted key never changes in place, and an unreadable row blocks a name | kept                                                         | the `#trust` tests                                      |
| A ticket has a secret besides the signatures                              | dropped: the signatures prove the host that the ticket names | "it refuses an accept that another trusted host signed" |

## Designer's calls

- The trusted hosts aren't in `readHostInfo`: any reader may ask for host info, and only a reader of
  the host may list them.

## Open questions

- The owner settles what a peer may finish once trust in it ends. The design ends all of it at once:
  each read of a file gets `readTrustEnd`.

## Builder decides

How a request is laid out for signing, which stays as it is, and how the abort signals are kept.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] `it refuses a peer whose trust ended after its call began` in
      `impd/build-arrival-host.test.ts` passes.
- [x] The key is made once, whole or not at all, and read back:
      `it reads the same key on a second start`,
      `it leaves no key file when the write of the key is cut off, and the next start makes one` and
      `it makes a whole key after a start that died half way through writing one` in
      `features/moves/trust/load-or-create-host-key.test.ts`
- [x] "it answers the same call twice with the same answer" passes for `open`, `accept`, `done` and
      `drop`: `it answers the call open twice with the same answer, and brings one imp`,
      `it answers the call accept twice with the same answer, and removes the imp once`, the same
      for `done`, and `it answers the call drop twice with the same answer` in
      `features/moves/tickets/create-move-tickets.test.ts`
- [x] A call that is old, repeated or signed for another request is refused:
      `it answers 401 for a call signed 90 s old` and `it refuses a call that it took before` in
      `impd/build-arrival-host.test.ts`, and
      `it refuses a request with the signature of another path, unsigned` and
      `it refuses a call whose body changed after it was signed` in
      `features/moves/tickets/create-peer-handler.test.ts`
- [x] The open reads of a host that is no longer trusted end, and no other host's:
      `it cuts a file that it serves once trust in the reader ends` in
      `features/moves/tickets/create-peer-handler.test.ts` and
      `#removeIssuer ends the open reads of that issuer, and no other issuer’s` in
      `features/moves/trust/create-trust-bundle.test.ts`
