#!/bin/sh
set -eu
cd "$(dirname "$0")"
npm ci --ignore-scripts --no-audit --no-fund
node bundle.js

docker run --rm --name nodi-plugin-editor \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -v "$(pwd)/..:/editor" -w /editor/.build \
  -e GOOS=wasip1 -e GOARCH=wasm -e CGO_ENABLED=0 -e GOWORK=off golang:1.26 \
  sh -ec 'cp "$(go env GOROOT)/LICENSE" ../licenses/go.txt
    go build -trimpath -buildvcs=false -buildmode=c-shared -ldflags="-s -w" -o ../main.wasm .'
wc -c ../ui/monaco.* ../ui/worker.js ../main.wasm
