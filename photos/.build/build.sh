#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker run --rm --name nodi-plugin-photos \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -v "$PWD:/plugin" \
  -w /plugin/.build -e CGO_ENABLED=0 -e GOWORK=off -e OWNER="$(id -u):$(id -g)" \
  golang:1.26 sh -ec '
    for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64; do
      export GOOS=${target%/*} GOARCH=${target#*/}
      output="../native/$GOOS-$GOARCH/photos"
      if [ "$GOOS" = windows ]; then output="$output.exe"; fi
      echo "Building $target"
      go build -trimpath -ldflags "-s -w" -o "$output" .
    done
    cp /usr/local/go/LICENSE ../licenses/Go.txt
    cp /go/pkg/mod/golang.org/x/image@v0.49.0/LICENSE ../licenses/x-image.txt
    cp /go/pkg/mod/github.com/gen2brain/gav1d@v0.4.1/COPYING ../licenses/gav1d.txt
    cp /go/pkg/mod/github.com/gen2brain/gav1d@v0.4.1/PATENTS ../licenses/gav1d-PATENTS.txt
    cp /go/pkg/mod/github.com/gen2brain/h265@v0.3.4/LICENSE ../licenses/h265.txt
    chown -R "$OWNER" ../native ../licenses
  '
