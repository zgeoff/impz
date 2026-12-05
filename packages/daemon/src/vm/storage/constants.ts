// A checkpoint's ID always carries a prefix, so no checkpoint takes either name.
export const LEGACY_SLEEP_NAME = 'sleep';

// The staging folder of a sleep has the shape of an artifact's staging key, so one rule reads the
// operation that owns it.
export const SLEEP_STAGE_PREFIX = 'new-';

// the files that a removal of an imp's sleep memory takes; the blocks its page handler served stay,
// because the next sleep replaces them
export const LEGACY_SLEEP_FILES = ['vmstate', 'mem', 'meta.json', 'meta.json.loading'] as const;
