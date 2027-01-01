interface PendingWork {
  // null when impd had not answered the call yet
  readonly operationID: string | null;

  // such as "restoring dev"
  readonly doing: string;

  // the sentence that says where to look when no operation is known
  readonly check: string;
}

export function formatPending(work: PendingWork): string {
  return work.operationID === null
    ? `pending: impd is still ${work.doing}. ${work.check}`
    : `pending: operation ${work.operationID} is still ${work.doing}. Call operation_wait with this ID.`;
}
