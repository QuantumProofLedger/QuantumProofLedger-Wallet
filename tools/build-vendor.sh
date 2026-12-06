#!/bin/sh
# Rebuilds src/lib/vendor.js. Needs Node 20+ and network access for npm.
#   tools/build-vendor.sh [work-dir]
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
WORK=${1:-"$HERE/.vendor-build"}
mkdir -p "$WORK"
cd "$WORK"
[ -f package.json ] || npm init -y >/dev/null
npm install --no-audit --no-fund esbuild@0.25 @noble/post-quantum@0.7.1 @noble/hashes@2.4.0 @scure/bip39@2.4.0 qrcode-generator@2.0.4
cp "$HERE/tools/vendor-entry.js" entry.js
npx esbuild entry.js --bundle --format=esm --minify --legal-comments=none --target=chrome111 --outfile=vendor.body.js
{ cat "$HERE/tools/vendor-header.txt"; cat vendor.body.js; } > "$HERE/src/lib/vendor.js"
echo "wrote src/lib/vendor.js ($(wc -c < "$HERE/src/lib/vendor.js") bytes)"
