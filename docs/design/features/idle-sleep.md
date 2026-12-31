# Finishing the idle sleep migration

Use this page to move [idle sleep](../../../services/daemon/src/features/idle-sleep/DESIGN.md) onto
the core's own calls. Maintain current behaviour only in that `DESIGN.md`.

## When guest activity hands out an `Imp`

`impd/create-activity-loop.ts` reads the imp again before it calls the feature, because guest
activity still hands out the old record. When [guest activity](../services/guest-activity.md) hands
out an `Imp`, pass `follow` to it unchanged, and delete that read.

## When the imps API moves

- Have the [imps API](./imps-api.md) call `explainAwake` for `imps.explain`. No client can ask
  before then.
- Have it show "now" as the last request of an imp with an open `proxy` use, as
  `imps/imps/imp-presenter.ts` does today.
