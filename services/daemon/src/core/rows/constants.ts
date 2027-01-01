// far above any account in the host image; an imp keeps its uid for life
export const JAIL_UIDS = { first: 900_000, count: 65_536 } as const;
export const TEMPLATE_BUILD_UID = JAIL_UIDS.first - 1;
