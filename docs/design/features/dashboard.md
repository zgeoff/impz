# The web pages that impd serves

What does impd do for its dashboard, beyond serving files?

You open `/ui/` in a browser, sign in, and see your imps change as you watch. From there you can
make, start and fork an imp, or open a console in it. The page is a client like any other: it calls
the [public API](../core/public-api.md) from the browser. impd only gives it its files.

## The whole feature

```ts
// features/dashboard
export interface DashboardDeps {
  readonly folder: string | null; // null: no pages were built into this impd
  readonly readFile: (path: string) => Promise<Blob | null>; // null when it isn't a file
}

const answersWithin = { seconds: 25 };

export function createDashboard(deps: DashboardDeps) {
  return {
    name: 'dashboard',
    routes: [
      { path: '/', on: ['api'], answersWithin, handle: async () => redirectTo('/ui/') },
      {
        path: '/ui/*',
        on: ['api'],
        answersWithin,
        handle: (request) => respondFile(deps, request),
      },
    ],
  } satisfies Feature & ApiPart;
}
```

It asks nothing of the core or of a service. It has no table, hook, loop, procedure or stored work,
and a restart of impd costs it nothing. The files need no credential, since they hold no data.
[Sign-in](./sign-in.md) owns the login and its cookie.

## Constraints

- A path that leaves the folder is refused with 400.
- A file under `assets/` has its hash in its name, so a browser keeps it for ever. One that is
  missing answers 404, never the page's shell, because a browser would run that HTML as a script.
- Every other path answers with the shell, which the browser checks again each time.
- No page may show the dashboard in a frame, because imps serve pages of their own on this host. The
  page may connect only to impd.
- Without a folder, `/ui/` answers 404 with the name of the setting that turns it on.

## How a page stays current

```ts
const { position } = await client.events.snapshot();

for await (const event of client.events.stream({ after: position })) {
  if (event.ev === 'Reset') {
    return startAgain(); // every kept answer is stale
  }

  markStale(event); // the open page asks again for that imp, and for nothing else
}
```

- The stream comes from [events and operations](./events-and-operations.md). An event about a
  command that ran makes no page ask again.
- Memory, sessions, images and tokens change without an event, so their page asks for them every 10
  s while it is open.
- A page names each imp by its ID, so an imp that gets another name keeps its page and its console.
- `allowedActions` on the imp decides which buttons show. A page works out no rule of its own.
- The `reason` of an event says what happened, such as `booted` for a cold boot and `woke` for a
  wake.
- A create shows as its operation until it ends. When the connection breaks, the page finds the
  operation again by its ID. When impd's answer to the create itself was lost, the page sends the
  create again with the same retry key, which gives the same operation. Closing the dialog or
  leaving the page ends that.
- Any 401 leads to the login. Logging out clears every kept answer first.
- After you remove an imp, the page leaves before it asks for that imp again.

## What can arrive in the middle

| Event                            | Outcome                                                             |
| -------------------------------- | ------------------------------------------------------------------- |
| impd restarts                    | the page says so, and goes on from its last position                |
| an asset of the page is missing  | the page loads itself again, once                                   |
| the session ends                 | the next call answers 401, and the page leads to the login          |
| the imp is removed or moves away | the page says that it is gone                                       |
| the imp's work is parked         | the page shows why, and offers only what `allowedActions` still has |
| a console loses its connection   | it says so, and offers a new shell                                  |

An agent needs no page for any of this: each fault comes from a call that it can make itself.

## Behaviour kept and changed

| Behaviour                                           | Here                                        | Test                                         |
| --------------------------------------------------- | ------------------------------------------- | -------------------------------------------- |
| a missing asset is 404, and nobody may frame a page | kept                                        | `create-dashboard-files.test.ts`             |
| any 401 leads to the login                          | kept                                        | `app-layout.test.tsx`, `login-page.test.tsx` |
| the page works out what a state allows              | dropped, for `allowedActions`               | `imp-page.test.tsx`, changed by the builder  |
| a create that loses its connection shows as failed  | changed: the page finds its operation again | `imps-page.test.tsx`                         |

## Builder decides

- the split of the browser code, which is an app of its own in `apps/dashboard`
- how a page looks, and how answers are kept in the browser

## Done when

Look beside each tick for the check. Unticked items remain open. Each test path starts in
`services/daemon/src/`, except those in `apps/`.

- [x] A page's path gets the shell, and a missing asset gets 404:
      `it serves the shell for an app route, uncached and unframeable` and
      `it answers 404 for a missing asset instead of the shell` in
      `features/dashboard/create-dashboard-files.test.ts`
- [x] A path outside the folder is refused:
      `it never serves a file outside the directory for %s, answering %d` in
      `features/dashboard/create-dashboard-files.test.ts`
- [x] The answer names the setting when no pages were built: `it says so when impd has no dashboard`
      in `features/dashboard/create-dashboard-files.test.ts`
- [x] A change that another client made is shown with no reload:
      `it shows a change impd streams without waiting for the next poll` in
      `apps/dashboard/src/routes/imps-page.test.tsx`
- [x] `it finds a create again after impd restarts` in
      `apps/dashboard/src/routes/imps-page.test.tsx`
- [x] The page shows only the actions that the caller may take:
      `it shows only the actions that the caller may take, for a caller with %s` in
      `apps/dashboard/src/routes/imp-page.test.tsx`
- [x] If you import the core in the dashboard feature, `bun run lint` fails under
      `daemon-dashboard-dependencies` in [the lint rules](../../../.oxlintrc.json).
