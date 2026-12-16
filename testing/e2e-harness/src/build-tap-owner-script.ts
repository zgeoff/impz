// The shell that prints the uid that owns a slot's tap. With namespaces the tap is `tap0` in the
// slot's namespace, and the host holds only the veth; without them it is `imp<slot>` on the host.
export function buildTapOwnerScript(slot: number): string {
  const ending = `-${String(slot)}$`;

  return `netns=$(ip netns list | awk '{print $1}' | grep -E '^imp-.*${ending}' | head -n 1)
if [ -n "$netns" ]; then
  ip netns exec "$netns" cat /sys/class/net/tap0/owner
else
  cat /sys/class/net/imp${String(slot)}/owner
fi`;
}
