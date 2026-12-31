# Wake proxy requests

The plain proxy, imp ports, HTTPS and tailnet sockets share the same request service. The listener
supplies the route and the transport. A public route carries the imp ID approved by its access
check.

The request holds a guest use while waking and forwarding. impd checks the route against the guest
returned by the wake. A named service must listen on its guest port before impd sends it the
request. Once the service listens, the proxy reads the imp again, because the service's port can
change during the wait.

The proxy keeps a map from each host label to an imp's ID, and updates the map when an imp changes.
When the map has no such label, the proxy reads the imps once more before it answers 404, because
the caller may have just created the imp. Each imp also has a port of its own. One queue opens and
closes these ports, so a close always ends before the next open of the same port.

When a slot is freed, the proxy ends every connection to it before another imp can take the slot.
The port of an imp that keeps its slot stays open meanwhile.

When the client disconnects, impd ends the guest use and cancels the upstream request. A wake in
progress runs to completion. The transport ends the use when an HTTP body finishes or a WebSocket
closes. impd releases each guest use and each public request slot once.
