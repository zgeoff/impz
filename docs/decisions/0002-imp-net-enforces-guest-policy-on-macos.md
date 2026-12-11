# 0002: imp-net enforces guest policy on macOS

- Date: 2026-11-30
- Decided by: the owner
- Status: decided

## Decision

On macOS, impd runs `imp-net` as the guest network isolation boundary. `imp-net` handles every guest
frame and enforces the guest's `open`, `public`, `box` or `none` network mode. On Linux, the kernel
enforces guest network policy.

## Why

- Users run the same commands on macOS and Linux. Each network mode permits the same traffic on
  both.
- In November 2026, a host process could receive every guest frame through
  Virtualization.framework's file-handle attachment without needing Apple's restricted networking
  entitlement.
  [Apple's file-handle attachment documentation](https://developer.apple.com/documentation/virtualization/vzfilehandlenetworkdeviceattachment)

## Rejected alternatives

| Option                                           | Why not                                                                                                                                                                                                                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run only `open` guests on Apple's NAT attachment | Users would lose the `public`, `box` and `none` modes on macOS.                                                                                                                                                                                                                     |
| Use Apple's bridged attachment                   | In November 2026, Apple required a restricted networking entitlement to use bridging. The daemon would still need a separate filter. [Apple's bridged attachment documentation](https://developer.apple.com/documentation/virtualization/vzbridgednetworkdeviceattachment)          |
| Use Packet Filter (PF) rules for each guest      | In 2024, Apple advised against using PF in distributed products because a product's rules can clash with rules from users, system services or other products. [Apple's Packet Filter guidance](https://developer.apple.com/documentation/technotes/tn3165-packet-filter-is-not-api) |
