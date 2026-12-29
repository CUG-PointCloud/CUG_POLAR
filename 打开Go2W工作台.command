#!/bin/bash
set -eu
cd "$(dirname "$0")"
if /usr/bin/curl --noproxy '*' -fs --max-time 1 http://127.0.0.1:8776/ | grep -q 'data-go2w-live="1"'; then
  exec /usr/bin/open http://127.0.0.1:8776/
fi
exec /usr/bin/python3 -u ./wired/mac/viewer.py "$@"
