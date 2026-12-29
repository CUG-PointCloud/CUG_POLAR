#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
exec ./dist/Lichtblick/start.command "$@"
