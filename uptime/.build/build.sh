#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p native
docker run --rm --name nodi-plugin-uptime \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -v "$PWD:/project" -w /project/.build \
  -e CGO_ENABLED=0 -e GOWORK=off -e OWNER="$(id -u):$(id -g)" golang:1.26 sh -eu -c '
    gofmt -w *.go
    for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64; do
      export GOOS=${target%/*} GOARCH=${target#*/}
      out="../native/$GOOS-$GOARCH/uptime"
      if [ "$GOOS" = windows ]; then out="$out.exe"; fi
      echo "Building $target"
      go build -trimpath -ldflags "-s -w" -o "$out" .
    done
    chown -R "$OWNER" ../native
  '
