// A hold is a lease with this label. It keeps an imp awake, and never refuses a sleep or a stop.
export const HOLD_LABEL = 'hold';

// the holder of the holds that impd took before a lease had one
export const LEGACY_PRINCIPAL = 'legacy';

// A lease with no end counts as one that ends at the last time a Date holds.
export const NO_END_MS = 8_640_000_000_000_000;
