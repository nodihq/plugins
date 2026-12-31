#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker run --rm --name nodi-plugin-archives \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -v "$PWD:/plugin" -w /plugin/.build \
  -e CGO_ENABLED=0 -e OWNER="$(id -u):$(id -g)" golang:1.26 sh -ec '
    trap "chown -R $OWNER ../native 2>/dev/null || true" EXIT
    export GOWORK=/tmp/go.work
    printf "go 1.26.0\nuse /plugin/.build\n" > "$GOWORK"
    # Keep 7z credentials out of the process-wide cache. Only change the
    # private build copy, never the shared module cache.
    go mod download github.com/bodgit/sevenzip
    cp -R "$(go list -m -f "{{.Dir}}" github.com/bodgit/sevenzip)" /tmp/sevenzip
    key=/tmp/sevenzip/internal/aes7z/key.go
    grep -Fq "_ = cache.Add(ck, key)" "$key"
    sed -i "/_ = cache.Add(ck, key)/d" "$key"
    go work edit -replace=github.com/bodgit/sevenzip=/tmp/sevenzip
    for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64; do
      export GOOS=${target%/*} GOARCH=${target#*/}
      binary=archives
      if [ "$GOOS" = windows ]; then binary=archives.exe; fi
      echo "Building $target"
      go build -trimpath -ldflags "-s -w" -o "../native/$GOOS-$GOARCH/$binary" .
    done
  '
