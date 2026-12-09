# dashboard

impd serves a web dashboard at `/ui/`, where an operator signs in and manages imps in the browser.

## Sub-features

- sign-in and imps: sign in, then list, create, open a console in, sleep and destroy imps. Can't be
  driven: the registry has no browser driver, and no run builds the dashboard into impd.

## How a user reaches it

- A browser at `/ui/` on impd's address.

## How to drive it

```wringer
bun verify http request --path /ui/
```

- On a run, see impd answer that the dashboard is not built into it. Drive the closest path, the
  same actions through the CLI in [imp-lifecycle](feature-imp-lifecycle.md).

## Gotchas

- The dashboard's own tests run with `bun run test:dashboard`, apart from `bun run test`.
