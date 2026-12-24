# Images from a Dockerfile

How does a Dockerfile become an image, and what is left when a build is cut?

A caller sends a folder with a Dockerfile, follows the build line by line, and gets an image that an
imp can start from. The build runs in a helper imp, so nothing from the Dockerfile runs on the host.
The [images service](../services/images.md) makes the helper and publishes the image. This feature
knows uploads, Dockerfiles and progress, and never makes an imp itself. This page is a sketch.

## The call

```ts
const upload = await client.images.uploadContext({ name: 'shop-web', body: tar, sizeBytes });
// { id: '0199…', expiresAt } or refused: TOO_MANY_REQUESTS { retryAfterS: 60 }, INSUFFICIENT_STORAGE

for await (const event of client.images.buildStream({ upload: upload.id, logs: true })) {
  // { kind: 'progress', phase: 'build', step: '3/7 RUN bun install', elapsedMs: 8100 }
  // { kind: 'log', text: '…', droppedLines: 0 }
  // { kind: 'image', image: { name: 'shop-web', digest: 'sha256:…' } }   always the last
}
```

| Procedure            | Answers with                                                 | When the caller leaves                |
| -------------------- | ------------------------------------------------------------ | ------------------------------------- |
| build-context upload | an upload ID, over plain HTTP because the body is a file     | the upload ends, and its room is free |
| `images.buildStream` | the events above; a failed build ends the stream in error    | the build ends                        |
| `images.build`       | the image, silent until then, so it declares `{ hours: 24 }` | the build ends                        |
| `images.builds`      | the builds and the waiting uploads of this host              | nothing                               |

A build takes an upload, or a folder on impd's own host. All four are declared as
[the public API](../core/public-api.md) says.

## What it asks for

```ts
// features/image-builds
export interface ImageBuildNeeds {
  readonly images: Pick<Images, 'withHelper' | 'newHold' | 'publishImage' | 'checkImage'>;
  readonly files: Pick<Files, 'createFiles' | 'withRoom'>;
  readonly tools: BuildTools;
}

// What the build does with a Dockerfile and with Docker in the guest. The feature list passes it in.
export interface BuildTools {
  // on the host, before any helper: a wrong Dockerfile costs no VM
  readonly readPlan: (context: string, dockerfile: string) => Promise<BuildPlan | Refused>;

  // pins each outside image by digest, then builds
  readonly runBuild: (guest: OpenGuest, plan: BuildPlan, run: BuildRun) => Promise<Built | Refused>;
  readonly exportDisk: (
    guest: OpenGuest,
    to: { readonly disk: string; readonly growRoom: (bytes: number) => Promise<void> },
    signal: Stop,
  ) => Promise<void>;
}

export interface BuildRun {
  readonly signal: Stop; // the client left, its credential ended, or impd stops
  readonly tell: (event: BuildEvent) => void;
}
```

```ts
async function buildImage(needs: ImageBuildNeeds, request: BuildRequest, run: BuildRun) {
  const plan = await needs.tools.readPlan(request.context, request.dockerfile);

  if (isRefused(plan)) {
    return plan;
  }

  const image = { kind: 'image', name: request.name, by: request.by } as const;
  const refused = await needs.images.checkImage(image);

  if (refused !== null) {
    return refused;
  }

  return needs.images.withHelper({ image: image.name, signal: run.signal }, async (helper) => {
    const guest = await helper.openGuest();

    if (isRefused(guest)) {
      return guest;
    }

    try {
      // the helper took a while to boot, and the caller's token or the name may have gone since
      const late = await needs.images.checkImage(image);

      if (late !== null) {
        return late;
      }

      const built = await needs.tools.runBuild(guest, plan, run);

      if (isRefused(built)) {
        return built;
      }

      const made = await needs.files.createFiles(
        { kind: 'image', hold: needs.images.newHold, roomBytes: 0 },
        ({ disk }, growRoom) => needs.tools.exportDisk(guest, { disk, growRoom }, run.signal),
      );

      return isRefused(made)
        ? made
        : await needs.images.publishImage(made.id, { ...image, ...built, sourceImp: null });
    } finally {
      guest.end();
    }
  });
}
```

It has no table, hook, part, loop or stored work. Uploads are files in a folder of its own, and
`beforeImps` empties that folder. The slots and the list of builds are in memory.

## An upload that waits for its build

The upload comes first and the build takes it, so something must keep the file and its disk room in
between.

- An upload holds one of the four slots and its room from its first byte until its build has ended.
  A caller is therefore refused before it sends a gigabyte, and never after.
- Its room is the `Content-Length`, or the limit for one upload when the header is missing. It is
  one `files.withRoom` call that returns when the upload is let go.
- An upload that no build takes within 5 minutes is removed. The refusal for a full host gives
  `retryAfterS`, and `images.builds` lists each waiting upload with its `expiresAt`.
- Only the caller that sent an upload can take it, and only once. Everyone else gets `NOT_FOUND`.

## Constraints

- The Dockerfile path stays inside the context. A folder on the host has its `.dockerignore`
  applied; an upload is taken as it was sent.
- Every image that a Dockerfile names is looked up once and pinned by digest. One without a registry
  digest is refused, and so is one with an `ONBUILD` trigger.
- A command in the helper runs as root and gets no credential of any imp. Its start has 30 s, and
  one whose start was never confirmed isn't sent again, since it might run twice.
- Input goes to the guest beside the reading of its output, because Docker writes logs while it
  reads.
- A progress event goes out every 15 s, so a quiet step doesn't look like a dead stream.
- A client that reads slowly has 1 MiB of log kept for it. After that, lines are dropped and counted
  in `droppedLines`. A slow reader never slows the build.
- The export keeps room in steps as it grows, through `growRoom`.

## What can arrive in the middle

| Event                         | While an upload waits              | While it builds or exports                                 | After it is published |
| ----------------------------- | ---------------------------------- | ---------------------------------------------------------- | --------------------- |
| impd is killed or restarts    | the next start empties the folder  | the build is lost; the images service removes what is left | the image is there    |
| the client leaves             | the upload stays for its 5 minutes | the command is killed, and the helper goes                 | the image stays       |
| the caller's token is removed | the take is refused                | `signal` ends the build                                    | the image stays       |
| the disk is full              | nothing                            | `INSUFFICIENT_STORAGE`, and nothing is kept                | nothing               |
| the helper's VM dies          | nothing                            | `BUILD_FAILED`, and nothing is kept                        | nothing               |
| impd stops                    | the upload is let go               | `signal` ends the build                                    | the image is there    |

A build isn't stored work. A caller whose stream ended without an image looks for the name with
`images.list`. When the digest isn't new, it builds again.

`BUILD_FAILED` has the step, its exit code and the last 20 lines, so an agent can correct the
Dockerfile without a second call.

## Where it strains

- It depends on one service for almost everything. The helper and the rules for names stay there
  because adding an image from a registry needs both.
- A name is judged three times: before the helper, right before the first pull, and in the commit.
  Only the last one counts. The first two save a build that couldn't be kept.

## Behaviour kept and changed

| Behaviour                                          | Here                                           | Test                                                        |
| -------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------- |
| uploads and builds share four slots                | kept                                           | `build-context-route.test.ts`                               |
| `images.builds` lists a waiting upload             | kept, and now with `expiresAt`                 | the builder writes "it lists until when an upload waits"    |
| a refused Dockerfile boots no VM                   | kept                                           | `create-image-builds.test.ts`                               |
| a client that leaves ends its build                | kept                                           | `run-image-op.test.ts`                                      |
| a storage clean-up waits for an export, or refuses | dropped: the core keeps the stage of open work | the builder writes "it cleans up while an image is written" |
| `images.build` answers after a long silence        | kept: its limit is declared                    | "it lets a silent call answer late" of the public API       |

## Builder decides

- the split of `BuildTools` into files, and how a step is read from Docker's output
- the words of each refusal

## Designer's calls

- The four slots and 5 minutes are today's numbers.

## Done when

- [ ] "it builds an image from an upload, and an imp starts from it"
- [ ] "it refuses a wrong Dockerfile before any helper boots"
- [ ] "it refuses a fifth upload before it reads the body, and says when to try again"
- [ ] "it gives an upload to its own caller, once"
- [ ] "it ends the build and removes the helper when the client leaves", at each phase
- [ ] "it keeps nothing of a build that a kill cut": no upload, helper or files after the next start
- [ ] "it drops log lines for a slow client, and counts them"
