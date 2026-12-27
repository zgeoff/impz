// The answer of every call that stores work. "result" is null while the work runs.
export interface Changed<T> {
  // null when nothing was stored: there was nothing left to do, or only settings changed
  readonly operationID: string | null;

  // parked: the work waits for something, and "error" says for what; a wait ends at once
  readonly state: 'running' | 'parked' | 'succeeded' | 'failed' | 'cancelled';
  readonly result: T | null;
  readonly error: ChangedError | null;
}

export interface ChangedError {
  readonly code: string;

  // the whole text, for a client to print as it is
  readonly message: string;
}

// in the input of each such call: up to 25 s, and none without it
export interface Waits {
  readonly waitSeconds?: number;
}
