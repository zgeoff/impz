# Wake proxy requests

The plain proxy, imp ports, HTTPS and tailnet sockets share the same request service. The listener
supplies the route and the transport. A public route carries the imp ID approved by its access
check.

The request holds a guest use while waking and forwarding. impd checks the route against the guest
returned by the wake. A named service must listen on its guest port before impd sends it the
request. The listener resolves that service again after the probe because the port can change during
the wait.

When the client disconnects, impd ends the guest use and cancels the upstream request. A wake in
progress runs to completion. The transport ends the use when an HTTP body finishes or a WebSocket
closes. impd releases each guest use and each public request slot once.
