# Images from a Dockerfile

This page settles how a Dockerfile becomes an image, and what is left when a build is cut short. A
caller sends a folder with a Dockerfile, follows the build line by line, and gets an image that an
imp can start from. The build runs in a helper imp, so nothing from the Dockerfile runs on the host.
The [images service](../services/images.md) makes the helper and publishes the image. This feature
knows uploads, Dockerfiles and progress, and never makes an imp itself.

## The call

```ts
const image = await client.createImage('shop-web', tar, {
  size: sizeBytes,
  onProgress: (event) => {}, // { type: 'progress', phase: 'build', step: '3/7 RUN bun install', elapsedMs: 8100 }
  onLog: (line) => {},
});
// { name: 'shop-web', digest: 'sha256:…' }
```

| Procedure            | Who may          | Answers with                                                  | When the caller leaves                |
| -------------------- | ---------------- | ------------------------------------------------------------- | ------------------------------------- |
| build-context upload | manages the host | 201 with the upload's ID; a `Route`, since the body is a file | the upload ends, and its room is free |
| `images.buildStream` | manages the host | its progress and log lines, then the image                    | the build ends                        |
| `images.build`       | manages the host | the image, silent until then, so it declares `{ hours: 24 }`  | the build ends                        |
| `images.builds`      | reads the host   | the builds and the waiting uploads of this host               | nothing                               |

- `createImage` sends the tar to the upload's route, and gives the ID from its 201 to
  `images.buildStream`. The route refuses with `TOO_MANY_REQUESTS { retryAfterS: 60 }` or
  `DISK_FULL`. A build that succeeds ends the stream with `{ type: 'image', image }`. Before that
  comes its progress. With `logs: true`, which `onLog` sets, its log lines come too, as
  `{ type: 'log', text, droppedLines }`.
- `images.buildStream` takes `{ upload }`, or `{ contextDir, name, dockerfile? }` for a folder on
  impd's own host. `images.build` takes only the folder, because a client may send that call again,
  and an upload can be taken once. The server checks the right on the host before impd reads that
  folder. `images.checkImage` then asks whether the name can be used.
- A failed build ends the stream in an error with the refusal, as any call would answer. A stream
  that ends with neither an image nor an error was cut.

## What it asks for

```ts
// features/image-builds
export interface ImageBuildDeps {
  readonly images: BuildImages;
  readonly rules: ImageRules;

  // keeps that much of the disk free of other work until the work ends, as files.withRoom does
  readonly withRoom: <T>(bytes: number, work: () => Promise<T>) => Promise<T | Refused>;

  // sends progress every 15 s, holds a slow reader's log lines, and ends in the build's answer
  readonly streamBuild: StreamBuild;

  // FORBIDDEN for a caller who may not manage the host; the upload's route asks it
  readonly checkHost: (caller: Caller) => Promise<Refused | null>;
  readonly recordBuild: (build: AuditedBuild, failure: unknown) => void;
  readonly formatRefusal: (refused: Refused) => Response;
  readonly startTimer: (fire: () => void, durationMs: number) => () => void;
  readonly nowMs: () => number;
  readonly log: Log;

  // where uploads wait, and the most that one may hold: IMP_BUILD_CONTEXT_MAX_MIB
  readonly settings: { readonly uploadFolder: string; readonly maxContextBytes: number };
}

// what the images service lends
export interface BuildImages {
  // the tag that a build leaves on its image in the helper, for the export to read
  readonly buildTag: string;
  readonly checkImage: (image: Pick<NewImage, 'name' | 'by'>) => Promise<Refused | null>;
  readonly withHelper: <T>(
    request: { readonly imageName: string; readonly by: BuildCaller; readonly signal: AbortSignal },
    work: (helper: Helper) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
}

export interface Helper {
  readonly name: string;
  readonly exec: GuestExec;

  // exports the built image and gives it its name
  readonly writeImage: (image: NewImage, signal: AbortSignal) => Promise<Image | Refused>;
}

// How the images service reads and judges an image from a registry. A pull uses the same rules.
export interface ImageRules {
  readonly readPlatform: (exec: GuestExec, signal: AbortSignal) => Promise<string>;
  readonly readInspect: (
    exec: GuestExec,
    ref: string,
    signal: AbortSignal,
  ) => Promise<PinInspect | null>;
  readonly checkRegistry: (ref: string) => string | null;
  readonly formatKey: (ref: string) => string;
  readonly checkPlatform: (
    subject: string,
    inspect: PinInspect,
    platform: string,
  ) => Refused | null;
  readonly pickRepoDigest: (ref: string, repoDigests: readonly string[]) => string | null;
  readonly formatFailure: (output: string) => string;
}
```

- **The service exports and names in one call.** The export writes a disk, which adds do too, so the
  images service has the only copy of that code. No image is left without a name, and the feature
  holds no files.
- **The feature runs Docker itself.** It reads the Dockerfile and runs the build through `exec`, so
  no other part has to hand it build tools.
- **The feature passes on the caller, and never the answer of a rights check.** The service reads
  the rights again in the transaction that names the image, because an earlier answer would be out
  of date there.

```ts
async function buildImage(deps: ImageBuildDeps, request: BuildRequest, report: HelperReport) {
  const refused = await deps.images.checkImage(request);

  if (refused !== null) {
    return refused;
  }

  const plan = await readBuildPlan(request.context, request.dockerfile);

  if (isRefused(plan)) {
    return plan;
  }

  return deps.images.withHelper(
    { imageName: request.name, by: request.by, signal: report.signal },
    async (helper) => {
      // the helper took a while to boot, and the caller's token or the name may have gone since
      const late = await deps.images.checkImage(request);

      if (late !== null) {
        return late;
      }

      const failed = await runBuild(helper.exec, plan, report);

      return failed ?? helper.writeImage({ ...request, ref: plan.ref }, report.signal);
    },
  );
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
  [`withRoom`](../../../services/daemon/src/core/files/disk-budget.ts) call holds it, and returns
  when the upload is let go.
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

| Code                | When                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `TOO_MANY_REQUESTS` | all four slots are taken; with `retryAfterS`                                                                                         |
| `DISK_FULL`         | no room for the upload or the image                                                                                                  |
| `PAYLOAD_TOO_LARGE` | the upload is over the limit                                                                                                         |
| `BAD_REQUEST`       | the upload is empty, or longer than its `Content-Length`; the plan refuses the Dockerfile; or an image that it names can't be pulled |
| `NOT_FOUND`         | the upload has run out, was taken, or belongs to another caller                                                                      |
| `BUILD_FAILED`      | a step of the Dockerfile failed, or the helper died                                                                                  |
| `BAD_GATEWAY`       | the Dockerfile frontend can't be pulled                                                                                              |
| from `checkImage`   | the caller no longer manages the host, or the name can't be used                                                                     |

## Behaviour kept and changed

| Behaviour                                          | Here                                           | Test                                                  |
| -------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------- |
| uploads and builds share four slots                | kept                                           | `impd/create-image-build-deps.test.ts`                |
| `images.builds` lists a waiting upload             | kept, and now with `expiresAt`                 | "it lists until when an upload waits"                 |
| a refused Dockerfile boots no VM                   | kept                                           | `impd/create-image-helpers.test.ts`                   |
| a client that leaves ends its build                | kept                                           | `run-image-op.test.ts`                                |
| a storage clean-up waits for an export, or refuses | dropped: the core keeps the stage of open work | "it cleans up while an image is written"              |
| `images.build` answers after a long silence        | kept: its limit is declared                    | "it lets a silent call answer late" of the public API |

## Builder decides

- the split of the build into files, and how a step is read from Docker's output
- the words of each refusal

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/`.

- [x] An image is built from an upload, and an imp starts from it:
      `it brings an uploaded context’s files, ENV and WORKDIR into the imp less what .dockerignore drops, and removes the image only once no imp boots it`
      in `services/daemon/e2e/journey-images-build.test.ts`
- [x] A wrong Dockerfile is refused before any helper boots:
      `it boots no builder for a Dockerfile the input guard refuses` in
      `impd/create-image-helpers.test.ts`
- [x] `it refuses a fifth upload before it reads the body, and says when to try again` in
      `features/image-builds/create-build-uploads.test.ts`
- [x] An upload goes to its own caller, once: `it refuses another caller's upload with not found`,
      `it keeps an upload for its owner after it refused another caller's take` in
      `features/image-builds/create-build-uploads.test.ts`, and
      `it refuses an upload that a build already took with not found` in
      `impd/create-image-build-deps.test.ts`
- [x] It ends the build and removes the helper when the client leaves, at each phase:
      `it ends an upload whose client leaves halfway, and keeps nothing of it` in
      `features/image-builds/create-build-uploads.test.ts`,
      `it stops writing once its signal aborts` in
      `features/image-builds/write-context-tar.test.ts`,
      `it ends the helper when the client leaves while the helper boots` in
      `services/images/builders/create-builders.test.ts`, and
      `it ends the build and removes the helper when the client leaves while the helper $moment` and
      `it ends a build that streams nothing, and removes the helper, when its client leaves` in
      `impd/create-image-build-deps.test.ts`
- [x] No upload, helper or files of a build that a kill cut are left after the next start:
      `it keeps nothing of a build that a kill cut` in `impd/create-image-build-deps.test.ts`
- [x] Log lines are dropped for a slow client, and counted:
      `it holds at most 1 MiB of build output for a client that has not read, and counts what it dropped`
      in `api/run-image-op.test.ts`
- [x] `it reads no folder of the host for a caller who may not manage the host` in
      `impd/create-image-helpers.test.ts`
- [x] `it ends a failed stream with BUILD_FAILED, the step and its last lines` in
      `impd/create-image-build-deps.test.ts`
- [x] `it answers DISK_FULL for an upload and for an export, and keeps nothing` in
      `impd/create-image-helpers.test.ts`
- [x] `it lists until when an upload waits` in `features/image-builds/create-build-uploads.test.ts`
- [x] `it cleans up while an image is written` in `impd/create-image-helpers.test.ts`
