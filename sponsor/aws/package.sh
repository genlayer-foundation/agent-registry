#!/bin/sh
set -eu
outdir=${1:?Supply an output directory outside the site build}
mkdir -p "$outdir"
node_modules/.bin/esbuild sponsor/aws/handler.mjs --platform=node --target=node24 --format=cjs --bundle --outfile="$outdir/index.js"
(cd "$outdir" && zip -q -X - index.js > sponsor.zip)
