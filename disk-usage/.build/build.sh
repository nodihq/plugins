#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker run --rm --name nodi-plugin-disk-usage \
  -v "$PWD:/plugin" \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -e CGO_ENABLED=0 -e GOWORK=off -e OWNER="$(id -u):$(id -g)" \
  -w /plugin/.build golang:1.26 sh -eu -c '
    for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64; do
      export GOOS=${target%/*} GOARCH=${target#*/}
      out="../native/$GOOS-$GOARCH/disk-usage"
      if [ "$GOOS" = windows ]; then out="$out.exe"; fi
      echo "Building $target"
      go build -trimpath -ldflags "-s -w" -o "$out" .
    done
    chown -R "$OWNER" ../native
  '
