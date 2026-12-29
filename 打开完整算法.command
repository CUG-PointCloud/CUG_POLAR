#!/bin/bash
set -eu
cd "$(dirname "$0")"
export GO2W_PORT=8778 GO2W_PROFILE=cug_wireless GO2W_SSH_PORT=22222 GO2W_USER=unitree GO2W_SHOW_HUMBLE=1
if /usr/bin/curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:8778/ | grep 'data-go2w-live="1"' >/dev/null; then
  exec /usr/bin/open 'http://127.0.0.1:8778/#mission'
fi
if [[ -f "$HOME/.go2w-cug/address" ]];then
  address="$(cat "$HOME/.go2w-cug/address")"
  if [[ "$address" =~ ^172\.27\.[0-9]{1,3}\.[0-9]{1,3}$ ]]; then
    export GO2W_HOST="$address" GO2W_AUTOCONNECT=1
  fi
fi
exec /usr/bin/python3 -B -u ./wired/mac/viewer.py "$@"
