#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker run --rm --name nodi-plugin-backup \
  -v "$PWD:/plugin" \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -w /plugin/.build -e OWNER="$(id -u):$(id -g)" \
  -e GOOS=wasip1 -e GOARCH=wasm -e CGO_ENABLED=0 -e GOWORK=off golang:1.26 sh -ec '
    go build -trimpath -buildvcs=false -buildmode=c-shared -ldflags="-s -w" -o ../backup.wasm .
    chown "$OWNER" ../backup.wasm
  '
