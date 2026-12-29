#!/bin/bash
set -eu
cd "$(dirname "$0")"
if /usr/bin/curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:8776/ | grep 'data-go2w-live="1"' >/dev/null; then
  exec /usr/bin/open http://127.0.0.1:8776/
fi
source ./network.sh
exec /usr/bin/python3 -u viewer.py "$@"
