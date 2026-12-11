# 0002: imp-net enforces guest policy on macOS

- Date: 2026-11-30
- Decided by: the owner
- Status: decided

## Decision

On macOS, impd runs `imp-net` to enforce the guest's `open`, `public`, `box` or `none` network mode.
Every guest frame passes through `imp-net`, which enforces guest network isolation. On Linux, the
kernel enforces guest network policy.

## Why

- Users run the same commands on macOS and Linux. Each network mode permits the same traffic on
  both.
- In November 2026, we had no network namespaces, TAP devices or supported host packet filter for
  guest traffic on macOS. Without Apple's restricted networking entitlement, a host process could
  receive every guest frame only through Virtualization.framework's file-handle attachment.
  [Apple's file-handle attachment documentation](https://developer.apple.com/documentation/virtualization/vzfilehandlenetworkdeviceattachment)
- `imp-net` uses gVisor's memory-safe Go network stack to reduce the risk that an attacker could use
  a hostile frame to run code as impd's user.

## Rejected alternatives

| Option                                           | Why not                                                                                                                                                                                                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run only `open` guests on Apple's NAT attachment | Users would lose the `public`, `box` and `none` modes on macOS, and impd would stop enforcing guest network policy there.                                                                                                                                                            |
| Use Apple's bridged attachment                   | In November 2026, Apple granted the required entitlement at its discretion and gave no timeline. impd would still need a separate filter. [Apple's bridged attachment documentation](https://developer.apple.com/documentation/virtualization/vzbridgednetworkdeviceattachment)      |
| Use Packet Filter (PF) rules for each guest      | In 2024, Apple said it did not support PF as an API and warned that a product's rules can conflict with rules set by users, system services or other products. [Apple's Packet Filter guidance](https://developer.apple.com/documentation/technotes/tn3165-packet-filter-is-not-api) |
