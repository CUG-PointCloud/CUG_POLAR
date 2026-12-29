# Run after env.sh on the Go2W host. Only start the two sensor drivers.
set -e
umask 077
logdir=$(mktemp -d /tmp/go2w-sensors.XXXXXXXX)
echo "LOGDIR=$logdir"
if ! pgrep -x xt16_driver >/dev/null && ! ss -lun | grep -q ':2368 '; then
  (cd "$HOME/slam_run/bin"
   setsid env LD_LIBRARY_PATH="$HOME/cyclonedds_ws/install/cyclonedds/lib" ./xt16_driver </dev/null >"$logdir/xt16.log" 2>&1 &
   echo $! >"$logdir/xt16.pid")
else
  echo 'XT-16 已运行或 UDP 2368 正被其他程序使用，跳过。'
fi
if ! pgrep -x orbbec_camera_n >/dev/null && ! fuser /dev/video* >/dev/null 2>&1; then
  source "$HOME/orbbec_ws/install/local_setup.bash"
  setsid ros2 launch orbbec_camera gemini_330_series.launch.py uvc_backend:=v4l2 ldp_power_level:=2 enable_point_cloud:=false </dev/null >"$logdir/camera.log" 2>&1 &
  echo $! >"$logdir/camera.pid"
else
  echo '相机正在使用，跳过。'
fi
sleep 6
for n in xt16 camera; do
  if [ -f "$logdir/$n.pid" ]; then
    ps -o pid,pgid,comm -p "$(cat "$logdir/$n.pid")" || echo "$n 驱动已退出，请检查日志。"
    tail -12 "$logdir/$n.log" | grep -ivE 'serial|sn:|ysn' |cut -c1-175
  fi
done
