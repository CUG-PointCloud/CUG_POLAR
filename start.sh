#!/usr/bin/env bash
set -eu
cd -P "$(dirname "$0")"
exec python3 -I -B ./dist/Lichtblick/start.py "$@"
