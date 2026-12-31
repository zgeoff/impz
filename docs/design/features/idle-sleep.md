# Finishing the idle sleep migration

Use this page to move [idle sleep](../../../services/daemon/src/features/idle-sleep/DESIGN.md) onto
the core's own calls. Maintain current behaviour only in that `DESIGN.md`.

## When the core sleeps an imp itself

[Step 14.5](../plan.md#14-memory-forks-and-a-whole-life-in-the-core) moves the sleep into the core.
Until then `impd/build-idle-sleep-drivers.ts` adapts today's sleep to the `trySleep` that the
feature takes. With 14.5, delete that file and call the core:

```ts
const slept = await deps.imps.tryWithImp(
  { id: imp.id, by: 'impd' },
  async (held) =>
    held.imp.vmID === imp.vmID && readLastUseMs(held.imp) === readLastUseMs(imp)
      ? held.sleep({ how: 'ifUnused', why: 'idle' })
      : null, // used since the look
);
```

- `tryWithImp` answers `BUSY` when somebody has the imp or waits for it.
- `ifUnused` refuses for an open use and before `awakeUntilMs`. The core counts a use before
  anything else, so a use that opens after the look wins.

## When guest activity hands out an `Imp`

`impd/create-activity-loop.ts` reads the imp again before it calls the feature, because guest
activity still hands out the old record. When [guest activity](../services/guest-activity.md) hands
out an `Imp`, pass `follow` to it unchanged, and delete that read.

## When the imps API moves

- Have the [imps API](./imps-api.md) call `explainAwake` for `imps.explain`. No client can ask
  before then.
- Have it show "now" as the last request of an imp with an open `proxy` use, as
  `imps/imps/imp-presenter.ts` does today.
