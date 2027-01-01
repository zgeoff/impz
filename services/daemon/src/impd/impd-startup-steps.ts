export const IMPD_STARTUP_STEPS = [
  'build',
  'check-list',
  'disks',
  'beforeImps',
  'networks',
  'cut-work',
  'match',
  'long-work',
  'claims',
  'afterImps',
  'open',
] as const;

export type ImpdStartupStep = (typeof IMPD_STARTUP_STEPS)[number];
