import { BUILD_CONTEXT_PATH, BuildContextErrorSchema, BuildContextUploadSchema } from '@impz/api';
import type { ImageOpEvent } from '@impz/api';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ORPCError, ResponseError } from '@orpc/client';

export interface UploadedBuild {
  readonly token: string;
  readonly query: string;
  readonly body: RequestInit['body'];

  // the Content-Length, by which impd holds disk for the upload, else by its whole limit
  readonly bodyBytes?: number;
  readonly logs?: boolean;
  readonly signal?: AbortSignal;
}

export async function runUploadedBuild(
  harness: Pick<TestImpd, 'impd' | 'buildClient'>,
  build: Readonly<UploadedBuild>,
): Promise<ImageOpEvent[]> {
  const signal = build.signal === undefined ? {} : { signal: build.signal };

  const response = await harness.impd.api.app.handle(
    new Request(`http://impd.test${BUILD_CONTEXT_PATH}?${build.query}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${build.token}`,
        ...(build.bodyBytes !== undefined && { 'content-length': String(build.bodyBytes) }),
      },
      body: build.body,
      ...signal,
    }),
  );

  const answer: unknown = await response.json();

  if (!response.ok) {
    const failure = BuildContextErrorSchema.parse(answer);

    throw new ORPCError(failure.code, {
      message: failure.message,
      data: failure.data,
      cause: new ResponseError({
        response: { status: response.status, headers: {}, body: undefined },
      }),
    });
  }

  const upload = BuildContextUploadSchema.parse(answer);

  const events = await harness
    .buildClient(build.token)
    .images.buildStream(
      { upload: upload.id, ...(build.logs !== undefined && { logs: build.logs }) },
      signal,
    );

  return Array.fromAsync(events);
}
