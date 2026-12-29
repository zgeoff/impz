interface ProgramUse<Imp> {
  readonly imp: Imp;
  readonly end: () => void;
}

export interface ProgramRequest<Imp, Stream> {
  readonly target: {
    readonly openGuest: (
      previous: Imp | undefined,
      mode: 'wake' | 'wait',
    ) => Promise<ProgramUse<Imp>>;
    readonly withGuest: <Result>(
      guest: Imp,
      run: (held: Imp) => Promise<Result>,
    ) => Promise<Result>;
  };
  readonly kind: 'program' | 'session' | 'attach';
  readonly session: string | undefined;
  readonly wakes: boolean;
  readonly setUp: 'skip' | 'optional' | 'required';
  readonly signal: AbortSignal | undefined;
  readonly env: readonly string[];
  readonly checkGuest?: (guest: Imp) => void;
  readonly open: (
    guest: Imp,
    env: readonly string[],
    signal: AbortSignal | undefined,
  ) => Promise<Stream>;
  readonly beforeStart?: (
    guest: Imp,
    signal: AbortSignal | undefined,
  ) => Promise<(stream: Stream, signal: AbortSignal | undefined) => Promise<void>>;
}
