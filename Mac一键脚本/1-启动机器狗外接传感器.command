#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
exec bash ./wired/mac/启动外接传感器.command "$@"
