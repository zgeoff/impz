// A checkpoint's ID always carries a prefix, so no checkpoint takes either name.
export const LEGACY_SLEEP_NAME = 'sleep';

// The staging folder of a sleep has the shape of an artifact's staging key, so one rule reads the
// operation that owns it.
export const SLEEP_STAGE_PREFIX = 'new-';

// the files that a removal of an imp's sleep memory takes; the blocks its page handler served stay,
// because the next sleep replaces them
export const LEGACY_SLEEP_FILES = [
  'vmstate',
  'mem',
  'mem.used',
  'meta.json',
  'meta.json.loading',
] as const;

// The first segment of a boot template's key. The templates folder holds the files of a template
// that an older impd built, and the work folder of each build.
export const TEMPLATES_NAME = 'templates';
export const BUILD_JAIL_ID = 'tpl-build';

// The staging key of a template build shares a sleep's shape, `templates/new-<build ID>`, so the
// build's own folder is the one place its files are written.
export const TEMPLATE_STAGE_PREFIX = 'new-';

// the files that a removal of a template that an older impd built takes
export const LEGACY_TEMPLATE_FILES = ['vmstate', 'mem', 'meta.json'] as const;

// the one drive that every template's snapshot records as its disk, in the templates folder
export const TEMPLATE_PLACEHOLDER_NAME = 'placeholder.ext4';

// A disk delta is a sequence of records, little-endian: `offset` (u64), `length` (u32), `kind`
// (u8: 0 data, 1 zero), then `length` bytes for a data record. A zero record punches a hole.
export const DELTA_HEADER_BYTES = 13;
export const DELTA_PAGE_BYTES = 4096;

// The writer sends whole runs of a ZFS disk's 16 KiB records, so a replay that rewrites a record
// leaves the earlier checkpoint's copy and allocates no more than the delta's length.
export const DELTA_RUN_ALIGN_BYTES = 16 * 1024;
export const DELTA_MAX_RECORD_BYTES = 1024 * 1024;
export const DELTA_KIND_DATA = 0;
export const DELTA_KIND_ZERO = 1;
export const DISK_TIMEOUT_MS = 120_000;

// Every part an artifact's manifest can name. Only a row from an older release names `zfs-stream`:
// the `zfs send` that a move between two ZFS hosts carried in place of the `disk`. It has no file of
// its own.
export const PART_NAMES = ['disk', 'vmstate', 'mem', 'zfs-stream'] as const;

// A create stages its files under `new-` and its operation's ID. The fetch of an older release staged
// each artifact under `fetch-`, its operation's ID and the artifact's ID.
export const CREATE_STAGE_PREFIX = 'new-';
export const FETCH_STAGE_PREFIX = 'fetch-';

// the folder of the artifacts folder where a destroyed imp's pinned checkpoints of the legacy layout
// are kept, so no artifact takes this name
export const RETIRED_DIRECTORY = 'retired';
