# Which host this is

A host has one ID for life. This service reads it, or makes it on the first start. It decides
nothing about an imp, and knows no other host.

The ID has four users. [Access](./access.md) and [`features/sign-in`](../features/sign-in.md) name
it as the issuer of each caller. [`features/tailnet-names`](../features/tailnet-names.md) marks its
entries with it, and [`features/moves`](../features/moves.md) sends it. Moves alone calls other
hosts, so the host's signing key and the list of trusted hosts are [its own](../features/moves.md).

## The value

```ts
const host = await readHostIdentity(dataFolder); // before the database opens

host.issuer; // host:4f1c0b9a2e7d4c55a1b2c3d4e5f60718
```

The type is in [`contract/services/host-identity.ts`](../contract/services/host-identity.ts). The
composition root reads it, and hands the `issuer` or the `hostID` to each part that needs one. The
service has no table, loop, hook or procedure, so it isn't a part of the
[feature list](../core/features-and-wiring.md#the-list).

The ID is in the file `tailnet-names/host-id` of the data folder. It isn't in the database, so a
copy of the database never makes a second host with this one's identity.

`HostFacts`, which say whether memory can wake here, are the core's. See
[drivers](../core/drivers.md).

## Rules

- The ID never changes. It is half of every owner stored on an imp, so a new one would leave each
  imp without its owner.
- The ID isn't Tailscale's node ID, which changes when a node registers again.
- Start-up makes the ID before it opens the database, and writes the file whole or not at all.
- An ID that isn't 32 hex digits stops the start with the file's path. impd never replaces it.

## What can arrive in the middle

| Event                                   | What happens                                                         |
| --------------------------------------- | -------------------------------------------------------------------- |
| impd is killed while it makes the ID    | the next start finds a whole file or none, and makes the missing one |
| the data folder comes from another host | the ID comes along: the operator must not run both                   |

## Today's behaviour

| Behaviour                               | Here    | Held by                                     |
| --------------------------------------- | ------- | ------------------------------------------- |
| the same ID after a restart             | kept    | `it reads back the same ID on a later call` |
| a file that holds no ID stops the start | changed | the builder writes one                      |

## What holds each boundary

| Boundary                     | Held by                                  | What that can't see             |
| ---------------------------- | ---------------------------------------- | ------------------------------- |
| nobody else makes an ID      | a type: each part takes the finished one | code that reads the file itself |
| the service imports no other | import lint                              | nothing known                   |

## Builder decides

- how the file is written whole, with the helper that secrets use
- the words of the error

## Designer's calls

- The file keeps its path in `tailnet-names/`, though that feature doesn't own it. Moving it risks
  every stored owner and gains a tidier folder.
- The signing key and the trust list are in moves, their only user. Turned down: keeping them here
  for a second feature that calls other hosts, which doesn't exist.

## Build steps

1. Move the ID into `services/host-identity`, changing nothing. Move the key and the trust list to
   moves.
2. Check the ID when it is read, and write it whole.

## Done when

- [ ] `it makes the ID once, and reads it back after a restart`
- [ ] `it leaves a whole ID or none when impd is killed during the first start`
- [ ] `it stops the start for an ID it can't read, and names the file`
- [ ] `it gives a daemon started from a database copy an ID of its own`
