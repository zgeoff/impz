# The web pages that impd serves

What does impd do for its dashboard, beyond serving files?

You open `/ui/` in a browser, sign in, and see your imps change as you watch. From there you can
make, start and fork an imp, or open a console in it. The page is a client like any other: it calls
the [public API](../core/public-api.md) from the browser. impd only gives it its files. This page is
a sketch.

## The whole feature

```ts
// features/dashboard
export interface DashboardNeeds {
  readonly folder: string | null; // null: no pages were built into this impd
  readonly readFile: (path: string) => Promise<Bytes | null>; // null when it isn't a file
}

const answersWithin = { seconds: 25 };

export function createDashboard(needs: DashboardNeeds) {
  return {
    name: 'dashboard',
    routes: [
      { path: '/', on: ['api'], answersWithin, handle: async () => redirectTo('/ui/') },
      {
        path: '/ui/*',
        on: ['api'],
        answersWithin,
        handle: (request) => respondFile(needs, request),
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
  missing answers 404, never the page's shell. A browser would run that HTML as a script.
- Each other path answers with the shell, which the browser checks again each time.
- No page may show the dashboard in a frame, because imps serve pages of their own on this host. The
  page may connect only to impd.
- Without a folder, `/ui/` answers 404 with the name of the setting that turns it on.

## How a page stays current

```ts
const { position } = await client.events.snapshot();

for await (const event of client.events.stream({ after: position })) {
  if (event.kind === 'Reset') {
    return startAgain(); // every kept answer is stale
  }

  markStale(event); // the open page asks again for that imp, and for nothing else
}
```

- The stream comes from [events and operations](./events-and-operations.md). An event about a
  command that ran makes no page ask again.
- What changes without an event is asked for every 10 s while its page is open: memory, sessions,
  images and tokens.
- A page names each imp by its ID, so an imp that gets another name keeps its page and its console.
- `allowedActions` on the imp decides which buttons show. A page works out no rule of its own.
- A change shows as its operation until it ends. When the stream breaks, the page finds the
  operation again by its ID.
- Any 401 leads to the login. Logging out clears every kept answer first.
- After you remove an imp, the page leaves before it asks for that imp again.

## Room for panels

Each page is one route with its own calls, and imports no other page. A later panel is one more
route and one line in the menu, and needs no change in impd. This design plans none.

## What can arrive in the middle

| Event                            | Outcome                                                             |
| -------------------------------- | ------------------------------------------------------------------- |
| impd restarts                    | the page says so, and goes on from its last position                |
| impd is upgraded under open page | a missing asset answers 404, and the page loads itself again        |
| the session ends                 | the next call answers 401, and the page leads to the login          |
| the imp is removed or moves away | the page says that it is gone                                       |
| the imp's work is parked         | the page shows why, and offers only what `allowedActions` still has |
| a console loses its connection   | it says so, and offers a new shell                                  |

An agent needs no page for any of this: each fault comes from a call that it can make itself.

## Where it strains

- The browser code is an app of its own, outside this folder, as the clients are. A change to a page
  touches that app alone.

## Behaviour kept and changed

| Behaviour                                           | Here                                        | Test                                                   |
| --------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------ |
| a missing asset is 404, and nobody may frame a page | kept                                        | `create-dashboard-files.test.ts`                       |
| any 401 leads to the login                          | kept                                        | `app-layout.test.tsx`, `login-page.test.tsx`           |
| the page works out what a state allows              | dropped, for `allowedActions`               | `imp-page.test.tsx`, changed by the builder            |
| a create that loses its connection shows as failed  | changed: the page finds its operation again | the builder writes "it finds a create after a break"   |
| adding an image is one silent call                  | changed: the page follows its stream        | the builder writes "it shows the progress of an image" |

## Builder decides

- how a page looks, and how answers are kept in the browser

## Done when

- [ ] "it serves the shell for a page's path, and 404 for a missing asset"
- [ ] "it refuses a path outside its folder"
- [ ] "it shows a change that another client made", with no reload
- [ ] "it finds a create again after impd restarts"
- [ ] "it shows only the actions that the caller may take"
- [ ] import lint refuses a planted import of the core from this folder
