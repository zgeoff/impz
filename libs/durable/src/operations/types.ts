// Where a new operation gets its ID. An ID sorts by the time it was made, so the source takes that
// time.
export interface OperationIdSource {
  readonly next: (nowMs: number) => string;
}

export type OperationGuard = Pick<ParkedOperation, 'kind' | 'targetId' | 'params'>;

export interface ParkedOperation {
  readonly id: string;
  readonly targetId: string | null;
  readonly kind: string;
  readonly canRetry: boolean;
  readonly params: unknown;
  readonly isUnknown: boolean;
  readonly why: string;
  readonly step?: string | null;
  readonly undoing?: boolean;
  readonly waitingForChild?: boolean;
}
