#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
exec bash ./wired/mac/实时查看.command "$@"
