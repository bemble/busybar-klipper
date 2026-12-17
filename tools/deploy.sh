#!/bin/sh
# Builds the app, installs it on the bar and launches it.
# busy-cli app install (CLI 0.6.0) stops after the upload on API 29.1.0, so the install is done by hand here.
# Usage: tools/deploy.sh [bar address, default 10.0.4.20 (USB)]
set -eu
BAR="http://${1:-10.0.4.20}"
APP=dev.bemble.klipper-status
cd "$(dirname "$0")/.."
# macOS tar would add ._* files for extended attributes.
export COPYFILE_DISABLE=1
npm run --silent typecheck
npm run --silent build
curl -s -X POST "$BAR/api/apps/quit" >/dev/null || true
KEY=$(curl -sf -X POST --data-binary "@dist/$APP.tgz" -H 'Content-Type: application/octet-stream' "$BAR/api/apps/stage" |
  sed -n 's/.*"install_key":\([0-9]*\).*/\1/p')
[ -n "$KEY" ] || { echo "stage failed" >&2; exit 1; }
curl -sf -X POST "$BAR/api/apps/install?install_key=$KEY" >/dev/null
curl -sf -X POST "$BAR/api/apps/launch?app_id=$APP" >/dev/null
echo "installed and launched $APP on $BAR"
