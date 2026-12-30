#!/usr/bin/env bash
set -eu
cd -P "$(dirname "$0")"
exec bash ./wired/desktop.sh live "$@"
