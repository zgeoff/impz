# e2e-ra: busybox and ra-send, so the ipv6 suite can play a guest that
# tries to be its host's router. A static binary keeps the image small.
FROM mirror.gcr.io/library/golang:1.27-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS build
WORKDIR /src
COPY ra-send.go .
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /ra-send ra-send.go

FROM mirror.gcr.io/library/busybox:1.38@sha256:850f8d5ddea5167d5818f023fbbf809d9dcffc9d3c844e597e26b27b401ab7d5
COPY --from=build /ra-send /usr/local/bin/ra-send
