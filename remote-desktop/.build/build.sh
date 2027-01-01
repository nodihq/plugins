#!/bin/sh
set -eu
cd "$(dirname "$0")"

npm ci --ignore-scripts --no-audit --no-fund
node bundle.mjs

cd ..
mkdir -p native licenses
docker run --rm --name nodi-plugin-remote-desktop \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -v "$PWD:/plugin" -w /plugin/.build \
  -e OWNER="$(id -u):$(id -g)" -e CGO_ENABLED=0 -e GOWORK=off golang:1.26 sh -ec '
    cp "$(go env GOROOT)/LICENSE" ../licenses/go.txt
    for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64; do
      export GOOS=${target%/*} GOARCH=${target#*/}
      binary=../native/$GOOS-$GOARCH/remote-desktop
      if [ "$GOOS" = windows ]; then binary=$binary.exe; fi
      echo "Building $target"
      go build -trimpath -ldflags "-s -w" -o "$binary" .
    done
    chown -R "$OWNER" ../native ../licenses/go.txt
  '
