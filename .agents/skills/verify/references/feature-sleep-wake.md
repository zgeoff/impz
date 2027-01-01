# sleep-wake

An idle imp sleeps and holds no RAM. The next request wakes it in about a tenth of a second, with
its files and running processes as they were. On a real VM.

## Sub-features

- sleep: `impz sleep` puts the imp to sleep by hand, and `impz list` shows it `sleeping` with no
  RAM. impd also sleeps an imp after its idle timeout.
- wake: an exec, a request to the imp's URL or `impz wake` wakes it, and `impz list` shows it
  `running`.
- what survives: a file written before the sleep, and a process started before it, with the same
  PID.
- explain: `impz explain <imp>` shows what keeps the imp awake, its last cold boots with the cause
  of each, and whether its next wake will be a cold boot.
- hold: `impz hold <imp> <time>` keeps it awake for a while, and prints the time it holds until.

## How a user reaches it

- The CLI, in the `shell` terminal program on `local-kvm`.

## How to drive it

```wringer
bun verify action create-imp --name wv-sleep
bun verify action exec-imp --name wv-sleep --command 'echo kept > /root/note; sleep 600 & echo $!'
bun verify action sleep-imp --name wv-sleep
bun verify imps list
bun verify action exec-imp --name wv-sleep --command 'cat /root/note; pgrep sleep'
bun verify imps list
```

- See the PID the first exec printed come back from `pgrep` after the wake.
- Then start `shell` with `bun verify terminal start shell`, type `impz explain wv-sleep --human`,
  and see no cold boot since the sleep.
- Type `impz hold wv-sleep 10m` in `shell`, and see the time it holds until. Wait some seconds for
  impd's next look at the guest. Then type `impz explain wv-sleep --human`, and see on the `awake`
  line that a lease or a hold keeps it awake.
- End with `bun verify action destroy-imp --name wv-sleep`.

## Gotchas

- Any exec wakes the imp, so read its state with `imps list` before you run one. `imps get` gives no
  state.
