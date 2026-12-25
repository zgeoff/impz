// Pulled from mirror.gcr.io, Google's cache of Docker Hub, because Docker Hub answers CI's
// anonymous pulls from a shared runner address with 429 Too Many Requests.
export const HEADSCALE_IMAGES = {
  headscale:
    'mirror.gcr.io/headscale/headscale:0.29.5@sha256:780ed2f9e85719a2211277433f2c8afb45105d0d25031949a6848a485f9e216d',
  tailscale:
    'mirror.gcr.io/tailscale/tailscale:v1.104.7@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4',
} as const;
