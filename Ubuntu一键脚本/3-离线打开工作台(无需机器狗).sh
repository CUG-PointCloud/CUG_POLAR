#!/usr/bin/env bash
set -eu
exec bash "$(dirname "$0")/../wired/desktop.sh" offline "$@"
