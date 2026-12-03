# 0002: imp-net enforces guest policy on macOS

- Date: 2026-11-30
- Status: decided

## Decision

On macOS, every guest frame goes through `imp-net`, a user-space forwarder that impd runs, and
`imp-net` enforces each imp's network mode: `open`, `public`, `box` and `none`. The guest isolation
boundary on a Mac is that process, where on Linux it is the kernel.

## Why

- macOS has no namespaces, no tap devices and no supported packet filter.
- The file-handle attachment is the only Virtualization.framework attachment that hands every frame
  to a process outside the VM with no restricted entitlement.
- With `imp-net`, a Mac host runs the same network modes as a Linux host, so a user's commands and
  an imp's policy don't change between them.
- `imp-net` is built on gVisor's netstack, which is memory-safe Go, so a hostile frame is unlikely
  to become code execution as impd's user.

## Rejected alternatives

| Option                                          | Why not                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| only `open` imps on the NAT attachment          | the Mac would enforce no policy, and `public`, `box` and `none` imps couldn't run there                       |
| the bridged attachment with Apple's entitlement | Apple grants `com.apple.vm.networking` at its discretion with no timeline, and impd would still need a filter |
| pf rules for each guest                         | Apple's developer support has said pf is not an API                                                           |

## Consequences

- A bug in `imp-net`'s frame handling can let a guest reach what its mode forbids, and `imp-net`
  runs as impd's user, which can read impd's database and keys. Run a fuzz test of the frame parser
  in CI before `imp-net` ships.
- Ship impd on macOS only after you measure `imp-net`'s throughput: a guest's `iperf3` to the host
  and a large download, against the same guest on the NAT attachment.
- When `imp-net` restarts, every guest on the Mac loses its open connections. Until check 6 of the
  save and restore spike shows that a running VM takes a new network connection, every running VM
  restarts too.
