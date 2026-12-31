#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
mkdir -p native
docker run --rm --name nodi-plugin-notify \
  -v "$PWD:/plugin" -w /plugin/.build \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -e CGO_ENABLED=0 -e GOWORK=off golang:1.26 sh -ec '
    for target in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64 windows-amd64; do
      export GOOS=${target%-*} GOARCH=${target#*-}
      output=../native/$target/notify
      if [ "$GOOS" = windows ]; then output=$output.exe; fi
      echo "Building $GOOS/$GOARCH"
      go build -buildvcs=false -trimpath -ldflags "-s -w" -o "$output" .
    done
  '
