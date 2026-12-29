#!/bin/bash
set -eu
cd "$(dirname "$0")"
export GO2W_PORT=8782 GO2W_OFFLINE=1 GO2W_AUTOCONNECT=0
if /usr/bin/curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:8782/api/connection | grep -q '"offline": true';then
  exec /usr/bin/open 'http://127.0.0.1:8782/#patrol'
fi
exec /usr/bin/python3 -Bu ./wired/mac/viewer.py "$@"
