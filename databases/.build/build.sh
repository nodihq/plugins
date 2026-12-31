#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p native
docker run --rm --name nodi-plugin-databases \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -v "$PWD:/plugin" -w /plugin/.build \
  -e OWNER="$(id -u):$(id -g)" -e CGO_ENABLED=0 -e GOWORK=off golang:1.26 sh -ec '
    for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64; do
      export GOOS=${target%/*} GOARCH=${target#*/}
      binary=../native/$GOOS-$GOARCH/databases
      if [ "$GOOS" = windows ]; then binary=$binary.exe; fi
      echo "Building $target"
      go build -trimpath -ldflags "-s -w" -o "$binary" .
    done
    chown -R "$OWNER" ../native
  '
