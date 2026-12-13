# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM golang:1.23-alpine AS build

WORKDIR /src

COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod \
    go mod download

COPY main.go login_logs.go ./
COPY web ./web

# This project intentionally publishes only a 32-bit ARMv7 image.
RUN --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 \
    go build -trimpath -ldflags="-s -w" -o /out/daohang .

FROM arm32v7/alpine:3.22

ARG APP_UID=10001
ARG APP_GID=10001

RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -S -g "${APP_GID}" daohang \
    && adduser -S -D -H -u "${APP_UID}" -G daohang -s /sbin/nologin daohang \
    && mkdir -p /app/data \
    && chown -R daohang:daohang /app

WORKDIR /app

COPY --from=build --chown=daohang:daohang /out/daohang /app/daohang

ENV LISTEN_ADDR=0.0.0.0:8080 \
    TZ=Asia/Shanghai

USER daohang

VOLUME ["/app/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/login || exit 1

ENTRYPOINT ["/app/daohang"]
