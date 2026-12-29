#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
if ! command -v python3 >/dev/null 2>&1; then
    printf '%s\n' '请先安装 Python 3，再重新启动。'
    exit 1
fi
exec python3 -I -B ./start.py "$@"
