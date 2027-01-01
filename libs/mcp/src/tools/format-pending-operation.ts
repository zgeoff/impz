// `doing` is what the operation does, such as "restoring dev"
export function formatPendingOperation(operationID: string, doing: string): string {
  return `pending: operation ${operationID} is still ${doing}. Call operation_wait with this ID.`;
}
