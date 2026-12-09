# api-lifecycle

Run this journey on the `local` target, because its fake VMs are enough. It runs no command in a
guest. Run it to check that an operator can create an imp, list it, put it to sleep and destroy it
through impd's API, and that:

- a token's grants limit what the token sees;
- a host can trust a peer's key;
- a call with a field its procedure does not define is refused and names the field;
- a host with `IMP_MOVE_SETS` off refuses a move over a set;
- an imp in a project is read by `project/name` and served at its own host label;
- the image list and the system info name the guest architecture.

Before the journey, run `bun verify use --target local`, `bun verify up` and `bun verify doctor`.

`bun verify up` also starts `impz events`, the CLI's event feed, and records what it prints.
`bun verify imp-events` reads that record, from the point that `use --feature` marks.

The journey's imp is `wv-api`, and its imp in a project is `wv-pr` in the project `wv-shop`. It also
makes `wv-grant-out`, an imp outside the token's grants. When a step's result differs from the End
state below, skip to `destroy-imp` for each of `wv-api`, `wv-grant-out` and `wv-shop/wv-pr`, so the
next run starts with none of them. `destroy-imp` exits 0 when the imp is already gone, so you may
also run it before `use --feature` to clear a leftover. `try-host-trust` clears a `wv-peer` that an
earlier run left, and `try-token-grants` deletes its own token.

## Journey

```bash
bun verify use --feature api-lifecycle
bun verify action create-imp --name wv-api
bun verify action create-imp --name wv-grant-out
bun verify action try-token-grants --covered wv-api --outside wv-grant-out
bun verify action try-host-trust
bun verify action try-move-set --name wv-api
bun verify action try-unknown-field
bun verify action destroy-imp --name wv-grant-out
bun verify imps list
bun verify images list
bun verify system guest-arch
bun verify action sleep-imp-by-id --name wv-api
bun verify action destroy-imp --name wv-api
bun verify action create-project-imp --name wv-pr --project wv-shop --label tier=web
bun verify imps get --name wv-shop/wv-pr
bun verify action destroy-imp --name wv-shop/wv-pr
bun verify imp-events --name wv-api
bun verify imps list
```

## End state

`imps list` acts with impd's root token, so `data.imps` lists every imp, each with its `name` and
`state`.

- `create-imp` returns `data.state: "running"`.
- The first `imps list` holds `wv-api` with state `running`.
- `try-token-grants` makes a token with `grants` of one `exec` grant on the names selector `wv-api`,
  and returns `data.grants` of that one grant, `data.listed` of `["wv-api"]` and no other imp,
  `data.outside` of `"NOT_FOUND"` for `wv-grant-out`, and `data.deleted: true`.
- `try-host-trust` returns `data.issuer` of `host:` and 32 hex digits, a `data.thumbprint`,
  `data.listed` of `["wv-peer"]`, `data.url` of `"http://100.64.0.99:7070"`, `data.refused` of
  `"CONFLICT"` for a second key under that name, `data.refusedUrl` of `"CONFLICT"` for the same key
  under another URL, and `data.remaining` of `[]`.
- The verify host leaves `IMP_MOVE_SETS` off, so `try-move-set` returns `data.moveSets: false` and
  `data.refused` of `"PRECONDITION_FAILED"` for the move of `wv-api`, which stays `running`.
- `try-unknown-field` returns `data.refused` of `"BAD_REQUEST"` and `data.keys` of `["scopes"]`:
  impd refuses a field that a procedure does not define, and names it.
- `images list` holds the image `tiny`, and every image has `arch: "x86_64"` or `arch: "arm64"`.
- `system guest-arch` returns `data.guestArch` of `"x86_64"` or `"arm64"`, the same as the `arch` of
  `tiny`.
- `sleep-imp-by-id` reads the imp's ID and puts it to sleep by that ID. It returns
  `data.state: "sleeping"`.
- Each `destroy-imp` of `wv-grant-out` and `wv-api` returns `data.existed: true`.
- `create-project-imp` returns `data.state: "running"`.
- `imps get` returns `data.name: "wv-pr"`, `data.project: "wv-shop"`, `data.labels` of
  `{"tier": "web"}`, and a `data.url` that holds `wv-pr--wv-shop`.
- The `destroy-imp` of `wv-shop/wv-pr` returns `data.existed: true`.
- `imp-events` exits 0. It found these events in this order, with others allowed between them:
  - `ImpAdded` with reason `created`;
  - `ImpChanged` to state `running`;
  - `ImpChanged` to state `sleeping`, with reason `slept`;
  - `ImpRemoved`.
- The last `imps list` holds no `wv-api`.
