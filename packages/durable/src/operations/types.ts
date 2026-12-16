// Where a new operation gets its ID. An ID sorts by the time it was made, so the source takes that
// time.
export interface OperationIdSource {
  readonly next: (nowMs: number) => string;
}
