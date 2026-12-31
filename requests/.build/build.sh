#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker run --rm --name nodi-plugin-requests \
  -v "$PWD:/plugin" -w /plugin/.build \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -e OWNER="$(id -u):$(id -g)" -e CGO_ENABLED=0 -e GOWORK=off golang:1.26 sh -eu -c '
    mkdir -p ../native
    trap "chown -R $OWNER ../native" EXIT
    for target in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64 windows-amd64; do
      export GOOS=${target%-*} GOARCH=${target#*-}
      output="../native/$target/requests"
      if [ "$GOOS" = windows ]; then output="$output.exe"; fi
      echo "$target"
      go build -trimpath -ldflags "-s -w" -o "$output" .
    done
  '
