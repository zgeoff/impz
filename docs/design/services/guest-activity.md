# Migrating guest activity

When you move a follower, follow the
[service types](../../../services/daemon/src/services/guest-activity/create-guest-activity.ts) and
keep the [wiring](../../../services/daemon/src/impd/create-activity-loop.ts) in one place. See the
[guest activity design](../../../services/daemon/src/services/guest-activity/DESIGN.md) for current
behaviour.

## Remaining work

- When claims move into the core, use the common claim and visibility checks for builders and moves.
- When the core supplies cumulative CPU time for a VM, replace the host counter adapter without
  consuming the resource sampler’s interval.
- When you move [sessions](../features/sessions.md), [the watchdog](../features/watchdog.md) and
  [idle sleep](../features/idle-sleep.md), give each feature its own follower. Preserve follower
  order and the distinction between `skipped` and `silent`.
- When the [imps API](../features/imps-api.md) takes over presentation, move the
  [presenter’s `readGuestActivity`](../../../services/daemon/src/imps/imps/imp-presenter.ts) into
  that API. Keep each answer tied to the original VM in responses, snapshots and replay.
