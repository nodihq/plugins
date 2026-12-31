#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p native
docker run --rm --name nodi-plugin-processes \
  -v nodi-gomod:/go/pkg/mod -v nodi-gobuild:/root/.cache/go-build \
  -v "$PWD/.build:/src:ro" -v "$PWD/native:/out" \
  -e OWNER="$(id -u):$(id -g)" -e CGO_ENABLED=0 \
  -w /build golang:1.26 sh -eu -c '
    cp /src/*.go /src/go.mod /src/go.sum .
    go work init .
    # gopsutil attempts to enable SeDebugPrivilege at startup. Omit that
    # block in a private copy so the plugin keeps the original token.
    mod=github.com/shirou/gopsutil/v4
    go mod download "$mod@v4.26.11"
    cp -R "/go/pkg/mod/$mod@v4.26.11" /tmp/gopsutil
    file=/tmp/gopsutil/process/process_windows.go
    grep -q "enable SeDebugPrivilege" "$file"
    sed -i "/enable SeDebugPrivilege/,/^}/c\\}" "$file"
    go work edit -replace="$mod=/tmp/gopsutil"
    for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64; do
      export GOOS="${target%/*}" GOARCH="${target#*/}"
      dir="/out/$GOOS-$GOARCH"
      name=processes
      if [ "$GOOS" = windows ]; then name=processes.exe; fi
      echo "Building $target"
      mkdir -p "$dir"
      go build -trimpath -ldflags "-s -w" -o "$dir/$name" .
      chown "$OWNER" "$dir" "$dir/$name"
    done
  '
