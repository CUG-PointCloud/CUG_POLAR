"""Start one loopback-only rosbridge endpoint with explicit capability allowlists."""

import argparse
import os
from pathlib import Path
import secrets
import subprocess

from .archive import load
from .contract import SERVICES, check_profile, require


def arguments(profile, mode, route):
    check_profile(profile)
    require(mode in ('wired', 'campus'), '请选择 wired 或 campus')
    wired = mode == 'wired'
    topics = profile['topics']
    allowed = ['/survey/status', '/go2w/telemetry', '/go2w/alert',
               topics['odom'], topics['image'] + '/compressed']
    if wired:
        allowed += list(topics.values()) + ['/tf', '/tf_static', '/utlidar/cloud']
    services = list(SERVICES) if wired else ['/survey/query']
    return [
        '--address', '127.0.0.1', '--port', '9090' if wired else '9091', '--url_path', route,
        '--topics_pub_glob', '[]', '--actions_glob', '[]',
        '--topics_sub_glob', repr(sorted(set(allowed))), '--services_glob', repr(services),
        '--call_services_in_new_thread', 'True', '--default_call_service_timeout', '6.0',
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['wired', 'campus'])
    parser.add_argument('--profile', type=Path, default=Path.home() / 'go2w_cfg' / 'profile.json')
    opts = parser.parse_args()
    route = '/' + secrets.token_urlsafe(20)
    args = arguments(load(opts.profile), opts.mode, route)
    cmd = ['ros2', 'run', 'rosbridge_server', 'rosbridge_websocket']
    # Older binaries may accept or ignore unrecognized ROS parameters.
    # Check their own CLI before exposing an endpoint and pass ordinary CLI flags.
    flags = subprocess.check_output(cmd + ['--help'], text=True, timeout=15)
    for flag in args[::2]:
        require(flag in flags, f'rosbridge_server 缺少 {flag}，请更新 Humble 软件包')
    port = args[args.index('--port') + 1]
    print(f'地面经 SSH 同端口转发后连接 ws://127.0.0.1:{port}{route}', flush=True)
    os.execvp('ros2', cmd + args)
