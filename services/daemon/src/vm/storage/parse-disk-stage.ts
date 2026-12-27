const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function parseDiskStage(
  name: string,
  openOperationIds: ReadonlySet<string>,
): 'open' | 'old' | 'replacement' | null {
  const isOld = name.startsWith('old-');

  if (!isOld && !name.startsWith('op-')) {
    return null;
  }

  const prefix = isOld ? 'old-' : 'op-';
  const id = name.slice(prefix.length);

  if (openOperationIds.has(id)) {
    return 'open';
  }

  if (!OPERATION_ID.test(id)) {
    return null;
  }

  return isOld ? 'old' : 'replacement';
}
