#!/bin/sh
case "$1" in
  *password*|*Password*) exec /usr/bin/osascript -e 'text returned of (display dialog "请输入 Go2W 机器狗的 SSH 密码（unitree@192.168.123.18）。仅用于本次 SSH 连接，不保存。若不知道密码，请点取消。" with title "POLAR 有线只读连接" default answer "" with hidden answer buttons {"取消", "连接"} default button "连接" cancel button "取消")' ;;
  *) exit 1 ;;
esac
