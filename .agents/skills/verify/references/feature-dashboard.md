# dashboard

impd serves a web dashboard at `/ui/`, where an operator signs in and manages imps in the browser.

## Sub-features

- the page: on `local-kvm`, impd serves the dashboard this checkout built with
  `bun run build:dashboard`. Without a build, and always on `local`, impd answers that the dashboard
  is not built into it.
- sign-in and imps: sign in, then list, create, open a console in, sleep and destroy imps. Can't be
  driven: the registry has no browser driver.

## How a user reaches it

- A browser at `/ui/` on impd's address.

## How to drive it

```wringer
bun verify http request --path /ui/
```

- Run `bun run build:dashboard` before `bun verify up` on `local-kvm`, then request `/ui/`, and see
  the dashboard's page. Drive the closest path to the pages, the same actions through the CLI in
  [imp-lifecycle](feature-imp-lifecycle.md).

## Gotchas

- Run the dashboard's own tests with `bun run test:dashboard`, apart from `bun run test`.
