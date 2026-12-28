// Pulled from mirror.gcr.io, Google's cache of Docker Hub, because Docker Hub answers CI's
// anonymous pulls from a shared runner address with 429 Too Many Requests.
export const HEADSCALE_IMAGES = {
  headscale:
    'mirror.gcr.io/headscale/headscale:0.29.5@sha256:780ed2f9e85719a2211277433f2c8afb45105d0d25031949a6848a485f9e216d',
  tailscale:
    'mirror.gcr.io/tailscale/tailscale:v1.106.6@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45',
} as const;
