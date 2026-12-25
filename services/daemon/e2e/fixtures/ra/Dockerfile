# e2e-ra: busybox and ra-send, so the ipv6 suite can play a guest that
# tries to be its host's router. A static binary keeps the image small.
FROM mirror.gcr.io/library/golang:1.26-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
COPY ra-send.go .
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /ra-send ra-send.go

FROM mirror.gcr.io/library/busybox:1.38@sha256:850f8d5ddea5167d5818f023fbbf809d9dcffc9d3c844e597e26b27b401ab7d5
COPY --from=build /ra-send /usr/local/bin/ra-send
