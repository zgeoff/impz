# Images from a Dockerfile

This page settles how a Dockerfile becomes an image, and what is left when a build is cut short. A
caller sends a folder with a Dockerfile, follows the build line by line, and gets an image that an
imp can start from. The build runs in a helper imp, so nothing from the Dockerfile runs on the host.
The [images service](../services/images.md) makes the helper and publishes the image. This feature
knows uploads, Dockerfiles and progress, and never makes an imp itself.

## The call

```ts
const upload = await client.images.uploadContext({ name: 'shop-web', body: tar, sizeBytes });
// { id: '0199…', expiresAt } or refused: TOO_MANY_REQUESTS { retryAfterS: 60 }, DISK_FULL

for await (const event of client.images.buildStream({ upload: upload.id, logs: true })) {
  // { type: 'progress', phase: 'build', step: '3/7 RUN bun install', elapsedMs: 8100 }
  // { type: 'log', text: '…', droppedLines: 0 }
  // { type: 'image', image: { name: 'shop-web', digest: 'sha256:…' } }   always the last
}
```

| Procedure            | Who may          | Answers with                                                  | When the caller leaves                |
| -------------------- | ---------------- | ------------------------------------------------------------- | ------------------------------------- |
| build-context upload | manages the host | 201 with the upload's ID; a `Route`, since the body is a file | the upload ends, and its room is free |
| `images.buildStream` | manages the host | the events above                                              | the build ends                        |
| `images.build`       | manages the host | the image, silent until then, so it declares `{ hours: 24 }`  | the build ends                        |
| `images.builds`      | reads the host   | the builds and the waiting uploads of this host               | nothing                               |

- A build takes `{ upload }`, or `{ contextDir, name, dockerfile? }` for a folder on impd's own
  host. The server checks the right on the host before impd reads that folder. `images.checkImage`
  then asks whether the name can be used.
- A failed build ends the stream in an error with the refusal, as any call would answer. A stream
  that ends with neither an image nor an error was cut.

## What it asks for

```ts
// features/image-builds
export interface ImageBuildDeps {
  readonly images: Pick<Images, 'withHelper' | 'newHold' | 'publishImage' | 'checkImage'>;
  readonly files: Pick<Files, 'createFiles' | 'withRoom'>;
  readonly access: Pick<Access, 'findCaller' | 'checkHost'>;
  readonly tools: BuildTools;
  readonly stopping: Stop;
  readonly nowMs: () => number;
  readonly log: Log;

  // where uploads wait, and the most that one may hold: IMP_BUILD_CONTEXT_MAX_MIB
  readonly settings: { readonly uploadFolder: string; readonly maxUploadBytes: number };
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

// what the image is, for publishImage
export type Built = Pick<NewImage, 'ref' | 'digest' | 'arch'>;

export type BuildPhase = 'upload' | 'pack' | 'build' | 'pull' | 'unpack' | 'copy';

export type BuildEvent =
  | {
      readonly type: 'progress';
      readonly phase: BuildPhase;
      readonly elapsedMs: number;
      readonly step?: string;
    }
  // 8192 characters at most; only when the caller asks for logs
  | { readonly type: 'log'; readonly text: string; readonly droppedLines: number }
  | { readonly type: 'image'; readonly image: Image };

export interface BuildRequest {
  readonly name: string;

  // a folder on this host: the upload, unpacked, or the caller's own
  readonly context: string;
  readonly dockerfile: string;

  // access.checkHost(caller, 'manage')
  readonly by: HostCheck;
}

export interface BuildRun {
  readonly signal: Stop; // the client left, its credential ended, or impd stops
  readonly tell: (event: BuildEvent) => void;
}
```

```ts
async function buildImage(deps: ImageBuildDeps, request: BuildRequest, run: BuildRun) {
  const image = { kind: 'image', name: request.name, ref: null, by: request.by } as const;
  const refused = await deps.images.checkImage(image);

  if (refused !== null) {
    return refused;
  }

  const plan = await deps.tools.readPlan(request.context, request.dockerfile);

  if (isRefused(plan)) {
    return plan;
  }

  return deps.images.withHelper({ image: image.name, signal: run.signal }, async (helper) => {
    const guest = await helper.openGuest();

    if (isRefused(guest)) {
      return guest;
    }

    try {
      // the helper took a while to boot, and the caller's token or the name may have gone since
      const late = await deps.images.checkImage(image);

      if (late !== null) {
        return late;
      }

      const built = await deps.tools.runBuild(guest, plan, run);

      if (isRefused(built)) {
        return built;
      }

      const made = await deps.files.createFiles(
        { kind: 'image', hold: deps.images.newHold, roomBytes: 0 },
        ({ disk }, growRoom) => deps.tools.exportDisk(guest, { disk, growRoom }, run.signal),
      );

      return isRefused(made)
        ? made
        : await deps.images.publishImage(made.id, { ...image, ...built, sourceImp: null });
    } finally {
      guest.end();
    }
  });
}
```

It declares its `procedures`, the upload's `Route` with `answersWithin: { hours: 24 }` and
`takesCookies: true`, and `beforeImps`. It has no table, hook, part, loop or stored work. Uploads
are files in a folder of its own, and `beforeImps` empties that folder. The slots and the list of
builds are in memory.

## An upload that waits for its build

- An upload holds one of the four slots and its room from its first byte until its build has ended.
  So a caller is refused before it sends a gigabyte, and never after.
- Its room is the `Content-Length`, or the limit for one upload when the header is missing. One
  [`withRoom`](../contract/core/files.ts) call holds it, and returns when the upload is let go.
- An upload that no build takes within 5 minutes is removed. The refusal for a full host gives
  `retryAfterS`, and `images.builds` lists each waiting upload with its `expiresAt`.
- Only the caller that sent an upload can take it, with the same credential, and only once. Everyone
  else gets `NOT_FOUND`.

## Constraints

- The Dockerfile path stays inside the context, and the file has 1 MiB at most. A folder on the host
  has its `.dockerignore` applied; an upload is taken as it was sent.
- Every image that a Dockerfile names is looked up once and pinned by digest. One without a registry
  digest is refused, and so is one with an `ONBUILD` trigger.
- A command in the helper runs as root and gets no credential of any imp. It has 30 s to start. When
  its start was never confirmed, it isn't sent again, since it might run twice.
- impd sends input to the guest while it reads the output, because Docker writes logs while it
  reads.
- A progress event goes out every 15 s, so a quiet step doesn't look like a dead stream.
- For a client that reads slowly, 1 MiB of log is kept. After that, lines are dropped and counted in
  `droppedLines`. A slow reader never slows the build.
- The export keeps room in steps as it grows, through `growRoom`. It ends when no byte comes for 120
  s.
- The name is checked before the helper, before the first pull, and in the commit. Only the last
  check counts. The others avoid a build that couldn't be kept.

## What can arrive in the middle

| Event                         | While an upload waits              | While it builds or exports                                 | After it is published |
| ----------------------------- | ---------------------------------- | ---------------------------------------------------------- | --------------------- |
| impd is killed or restarts    | the next start empties the folder  | the build is lost; the images service removes what is left | the image is there    |
| the client leaves             | the upload stays for its 5 minutes | the command is killed, and the helper goes                 | the image stays       |
| the caller's token is removed | the take is refused                | `signal` ends the build                                    | the image stays       |
| the disk is full              | nothing                            | `DISK_FULL`, and nothing is kept                           | nothing               |
| the helper's VM dies          | nothing                            | `BUILD_FAILED`, and nothing is kept                        | nothing               |
| impd stops                    | the upload is let go               | `signal` ends the build                                    | the image is there    |

A build isn't stored work. A caller whose stream ended without an image looks for the name with
`images.list`. When the digest isn't new, it builds again.

`BUILD_FAILED` has the step, its exit code and the last 20 lines, so an agent can correct the
Dockerfile without a second call.

## Refusals

| Code                | When                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `TOO_MANY_REQUESTS` | all four slots are taken; with `retryAfterS`                                                 |
| `DISK_FULL`         | no room for the upload or the image                                                          |
| `PAYLOAD_TOO_LARGE` | the upload is over the limit                                                                 |
| `BAD_REQUEST`       | the upload is empty, or longer than its `Content-Length`; or the plan refuses the Dockerfile |
| `NOT_FOUND`         | the upload has run out, was taken, or belongs to another caller                              |
| `BUILD_FAILED`      | a step of the Dockerfile failed, or the helper died                                          |
| `BAD_GATEWAY`       | the Dockerfile frontend can't be pulled                                                      |
| from `checkImage`   | the caller no longer manages the host, or the name can't be used                             |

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

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/`.

- [x] An image is built from an upload, and an imp starts from it:
      `it brings an uploaded context’s files, ENV and WORKDIR into the imp less what .dockerignore drops, and removes the image only once no imp boots it`
      in `services/daemon/e2e/journey-images-build.test.ts`
- [x] A wrong Dockerfile is refused before any helper boots:
      `it boots no builder for a Dockerfile the input guard refuses` in
      `imps/images/build/create-image-builds.test.ts`
- [ ] "it refuses a fifth upload before it reads the body, and says when to try again"
- [x] An upload goes to its own caller, once: `it refuses another caller's upload with not found`
      and `it refuses an upload that a build already took with not found` in
      `surface/images/build-context-route.test.ts`
- [ ] "it ends the build and removes the helper when the client leaves", at each phase
- [ ] "it keeps nothing of a build that a kill cut": no upload, helper or files after the next start
- [x] Log lines are dropped for a slow client, and counted:
      `it holds at most 1 MiB of build output for a client that has not read, and counts what it dropped`
      in `imps/images/build/run-image-op.test.ts`
- [ ] "it reads no folder of the host for a caller who may not manage the host"
- [ ] "it ends a failed stream with BUILD_FAILED, the step and its last lines"
- [ ] "it answers DISK_FULL for an upload and for an export, and keeps nothing"
- [ ] "it lists until when an upload waits"
- [ ] "it cleans up while an image is written"
