// Reads an upload until it ends, or for a bounded wait, so an answer never waits for one that the
// client holds open. Bun drops the rest of a body once its request has an answer.
export async function readUpload(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (body === null) {
    return;
  }

  const reader = body.getReader();
  const waited = waitOut();
  let isDone = false;

  while (!isDone) {
    const next = await Promise.race([reader.read(), waited]);

    isDone = next.done;
  }
}

// long enough for a whole upload on loopback to arrive
const UPLOAD_WAIT_MS = 100;

async function waitOut(): Promise<{ readonly done: true }> {
  await Bun.sleep(UPLOAD_WAIT_MS);

  return { done: true };
}
