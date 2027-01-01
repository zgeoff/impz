// Bun's WebSocket client. lib.dom's type, which wins where it is loaded, leaves `terminate` out.
export type UpstreamSocket = WebSocket & { readonly terminate: () => void };
