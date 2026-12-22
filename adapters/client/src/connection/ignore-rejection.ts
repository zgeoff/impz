// Marks a rejection as handled. The reason is for the reader, and nothing reads it at run time.
// This package is published, so it keeps its own copy of the helper in `@zgeoff/std`, which its
// users would otherwise have to install.
export function ignoreRejection(promise: Promise<unknown>, reason: string): void;

export function ignoreRejection(promise: Promise<unknown>): void {
  startSettling(promise);
}

// `allSettled` never rejects. The return type hides its promise, which needs no wait.
function startSettling(promise: Promise<unknown>): unknown {
  return Promise.allSettled([promise]);
}
