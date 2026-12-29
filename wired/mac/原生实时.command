#!/bin/bash
set -eu
cd "$(dirname "$0")/../.."
if ! curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:8776/ | grep 'data-go2w-live="1"' >/dev/null; then
  open -a Terminal "$PWD/wired/mac/实时查看.command"
  for i in {1..90}; do
    if curl --noproxy '*' -fs --max-time 1 http://127.0.0.1:8776/ >/dev/null; then break; fi
    sleep 1
  done
fi
if ! curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:8765/go2w.json | grep -q 'go2w-survey'; then
  ./dist/Lichtblick/start.command --no-browser &
  host_pid=$!
  trap 'kill "$host_pid" 2>/dev/null || true' EXIT
  sleep 1
  kill -0 "$host_pid"
fi
if lsof -nP -iTCP:8767 -sTCP:LISTEN >/dev/null; then
  open 'http://127.0.0.1:8765/?ds=foxglove-websocket&ds.url=ws%3A%2F%2F127.0.0.1%3A8767&openIn=web'
  exit 0
fi
nodebin="$(command -v node || echo '/Applications/ChatGPT.app/Contents/Resources/node')"
"$nodebin" --import tsx wired/mac/native-live.ts "$@"
