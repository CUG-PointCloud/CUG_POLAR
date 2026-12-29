#!/bin/bash
set -eu
cd "$(dirname "$0")"
source ./network.sh
export SSH_ASKPASS="$PWD/askpass.command" SSH_ASKPASS_REQUIRE=force DISPLAY=:0
echo '将在机载电脑上启动 XT-16 和 Gemini 335L，现有驱动不重启。'
cat env.sh sensors.sh | /usr/bin/ssh -T -o ConnectTimeout=5 -o NumberOfPasswordPrompts=1 -o StrictHostKeyChecking=accept-new unitree@192.168.123.18 'bash -s'
echo '驱动检查结束。请打开「实时查看.command」，以页面上的话题接收状态为准。'
