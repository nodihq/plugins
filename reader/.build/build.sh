#!/bin/sh
set -eu
cd "$(dirname "$0")"
npm ci --ignore-scripts --no-audit --no-fund
# Only the unmodified OFL font files are distributed.
curl -fsSL --retry 3 https://deb.debian.org/debian/pool/main/f/fonts-liberation2/fonts-liberation2_2.1.5-1_all.deb -o node_modules/fonts.deb
echo "35ffaa54f117e633e89a5da89af235a073b34dbe582726fbf6989568f7fd9bda  node_modules/fonts.deb" | sha256sum -c -
dpkg-deb -x node_modules/fonts.deb node_modules/fonts
node build.mjs
for file in ../backend/*.js ../ui/*.js; do
  node --check "$file"
done
