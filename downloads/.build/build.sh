#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker run --rm --name nodi-plugin-downloads \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -v "$PWD:/plugin" -w /plugin/.build \
  -e CGO_ENABLED=0 -e GOWORK=off -e OWNER="$(id -u):$(id -g)" golang:1.26 sh -eu -c '
    for target in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64 windows-amd64; do
      export GOOS=${target%-*} GOARCH=${target#*-}
      out=../native/$target/downloads
      if [ "$GOOS" = windows ]; then out=$out.exe; fi
      go build -trimpath -ldflags "-s -w" -o "$out" .
      chown "$OWNER" "$out"
    done
    chown "$OWNER" ../native ../native/*
  '
