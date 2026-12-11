# Dashboard

impd serves a web dashboard at `/ui/` on its API port: `http://localhost:7070/ui/` on the host, or
`http://<tailnet-host>:7070/ui/` on your tailnet. `/` redirects there. With
[HTTPS on your own domain](./https.md), `https://<IMP_DOMAIN>` opens it, or `https://<IMP_API_HOST>`
when that is set. To use it, open that URL and [log in](#log-in). To change it, see
[Build and run it](#build-and-run-it) and [Tests](#tests).

## What it shows

- **Imps**: every imp, as `project/name` for one in a project, with its labels, state, RAM, CPU,
  disk use, last activity and URL, and notes: why it failed, why its next wake boots cold, which
  parts it runs outdated, a hold that keeps it awake, and an agent that stopped answering
  ([the watchdog](../architecture/guests/lifecycle.md#restart-and-adoption)). Each row has the
  buttons that fit its state (sleep, wake, start, stop, restart), the console and destroy. **New
  imp** opens a form for the name, image, memory, vCPUs and HTTP port; leave a field blank for
  impd's default, as `impz new` does. A page names the imp by its ID in the address, such as
  `/ui/imps/<id>`, because two projects can hold one name.
- **One imp**: its details with its project, labels and disk use, both URLs, CPU use with a form for
  the limit and the weight, the checkpoints (take, restore, fork, delete) and a fork of its disk as
  it is now.
- **Console**: a login shell in the browser (xterm.js), the one `impz console --no-session` opens,
  with no detachable session. It wakes a sleeping imp. Closing the tab ends the shell.
- **Images**: add one from an image ref, or delete one.
- **RAM**: the budget, what awake imps own, what the governor holds back for boots and wakes, and
  the RAM each awake imp owns and has resident.
- **Tokens**: make a scoped token, which shows its secret once, or delete one. Only a `manage` token
  with no imp patterns sees this view ([tokens](./tokens.md)). The nav shows who the session runs
  as.

Views follow impd's [event stream](./events.md): a change shows as impd makes it. What moves with no
event, such as RAM in use, sessions and last activity, refreshes every 10 s. When the stream ends,
the dashboard opens it again after 2 s and refreshes every view.

## Log in

Log in once with a token: the root token in `/var/lib/imp/token` on the host,
`scripts/dev/dev.sh token` for a dev instance, or a token from `impz token new`. impd answers with a
session cookie and the browser never keeps the token. The session acts with that token's scope and
lasts 30 days. Log out clears it in that browser; removing the token ends its sessions, and a new
root token ends every session. A tailnet member that an
[`IMP_TAILNET_IDENTITIES`](./tokens.md#tailnet-identity) rule matches needs no login. When you
change the dashboard or its login, keep these rules, because the session cookie stands in for the
token: the browser never holds the token, and a session carries no more scope than its token and
ends with it. See [the daemon](../architecture/access/authorization.md#caller-identity) for the
details and the security model.

## Build and run it

The release image has the dashboard built in. From the repo:

```sh
bun run build:dashboard                    # packages/dashboard/dist, which the dev instance serves
cd packages/dashboard && bun run dev       # Vite on :5173, /rpc, /auth and /exec go to the dev impd
```

The Vite dev server forwards to impd at `7070 + IMP_DEV_PORT_OFFSET` and keeps the Host header, so
the login works on `http://localhost:5173/ui/` too.

## Tests

```sh
bun run test:dashboard                     # component tests against a fake impd, under happy-dom
cd packages/dashboard && bunx playwright test   # end to end, against a running dev instance
```

The component tests render the whole app over a fake impd that implements the API contract, so a
query goes through the SDK and oRPC's wire format. They run in their own `bun test`: the DOM they
register must not reach the daemon's tests, and the root `bun test` skips the package.

The end-to-end test logs in, creates an imp, runs a command in its console, sleeps and destroys it,
then logs out. The `dashboard` suite of the
[end-to-end harness](../runbooks/development.md#end-to-end-tests) builds the dashboard, installs
Playwright's pinned Chromium and runs it; it is in the `fast` set CI runs:

```sh
scripts/test-e2e.sh --only dashboard
```

To run the test on its own, run `bun run build:dashboard` and
`bun run --cwd packages/dashboard e2e:install` first. It reads `IMP_URL` (default: the dev instance
at `7070 + IMP_DEV_PORT_OFFSET`) and `IMP_TOKEN`.

## Not yet

- Detachable sessions in the console view. `impz console` and `impz attach` have them; the view
  takes a terminal source, so attaching to a session is a second source next to the login shell.
