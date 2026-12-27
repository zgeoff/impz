export interface StopNotice {
  readonly to: 'sleeping' | 'stopped';
  readonly how: 'asked' | 'forced' | 'ifUnused' | 'shutdown' | 'restart';
}

export interface StopTarget {
  readonly id: string;
  readonly name: string;
}

export type StopWrite = () => Promise<void>;

export interface StopHooks {
  readonly requiredStopRows?: 'forced';
  readonly beforeStop: (
    imp: StopTarget,
    notice: StopNotice,
    signal: AbortSignal,
  ) => Promise<Error | StopWrite | null>;
}

export interface MoveOmission {
  readonly count: number;
  readonly what: string;
}

export interface StopPart {
  readonly name: string;
  readonly hooks?: StopHooks;
  readonly readMoveOmission?: (id: string) => Promise<MoveOmission | null>;
}
