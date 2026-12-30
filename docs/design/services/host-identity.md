# Which host this is

The [host ID](../../../services/daemon/src/services/host-identity/DESIGN.md) survives a restart and
stays out of a database copy. At startup, impd reads
[the ID and issuer](../../../services/daemon/src/services/host-identity/read-value.ts) before it
opens the database. In step 15.5b, protect the ID against interrupted writes and move the signing
key and trust list to [moves](../features/moves.md).

`HostFacts`, which say whether memory can wake here, are the core's. See
[drivers](../core/drivers.md).

## Rules for 15.5b

- The ID never changes. It is half of every owner stored on an imp, so a new one would leave each
  imp without its owner.
- The ID isn't Tailscale's node ID, which changes when a node registers again.
- Start-up makes the ID before it opens the database, and writes the file whole or not at all.
- A valid ID has 32 lowercase hex digits. If the ID has another format, impd leaves the file intact
  and stops with its path.

## What can arrive in the middle

| Event                                   | What happens                                                         |
| --------------------------------------- | -------------------------------------------------------------------- |
| impd is killed while it makes the ID    | the next start finds a whole file or none, and makes the missing one |
| the data folder comes from another host | the ID comes along: the operator must not run both                   |

## Today's behaviour

| Behaviour                               | Here    | Held by                                                                                        |
| --------------------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| the same ID after a restart             | kept    | `it reads back the same ID on a later call`                                                    |
| a file that holds no ID stops the start | changed | `it stops startup for a bad host ID in a $kind before opening the database and names the file` |

## What holds each boundary

| Boundary                     | Held by                                  | What that can't see             |
| ---------------------------- | ---------------------------------------- | ------------------------------- |
| nobody else makes an ID      | a type: each part takes the finished one | code that reads the file itself |
| the service imports no other | import lint                              | nothing known                   |

## Builder decides

- how the file is written whole, with the helper that secrets use
- the words of the error

## Designer's calls

- The file keeps its path in `tailnet-names/`, though that feature doesn't own it. Moving it would
  risk every stored owner for a tidier folder.
- Move the signing key and trust list to moves, their only user.

## Build steps

1. In 15.5b, move the key and the trust list from `identity/trust` to `features/moves/trust`.
2. In a separate commit, check the ID when it is read and write it whole.

## Done when

Each path starts in `services/daemon/src/`.

- [x] `it makes the ID once, and reads it back after a restart` in `impd/create-impd.test.ts`
- [x] `it leaves a whole ID or none when killed $at on first start` in
      `services/host-identity/read-value.test.ts`
- [x] `it stops startup for a bad host ID in a $kind before opening the database and names the file`
      in `impd/create-impd.test.ts`
- [x] `it gives a daemon started from a database copy an ID of its own` in
      `impd/create-impd.test.ts`
