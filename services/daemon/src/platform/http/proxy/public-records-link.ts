export interface RecordsStatus {
  readonly isOk: boolean;
  readonly error: string | null;
  readonly at: number;
}

interface PublicRecords {
  readonly updatePublicRecords: () => Promise<RecordsStatus>;
  readonly readRecordsStatus: () => RecordsStatus | null;
}

export interface PublicRecordsLink {
  readonly update: () => Promise<RecordsStatus | null>;
  readonly readStatus: () => RecordsStatus | null;
}

export function createPublicRecordsLink(service: PublicRecords | null): PublicRecordsLink {
  return {
    update: () => (service === null ? Promise.resolve(null) : service.updatePublicRecords()),
    readStatus: () => service?.readRecordsStatus() ?? null,
  };
}
