"""The client cannot specify executable names, argv, topics or file paths."""

import os
import signal
import subprocess


class Child:
    def __init__(self, argv, log):
        with log.open('ab') as stream:
            self.proc = subprocess.Popen(argv, stdout=stream, stderr=subprocess.STDOUT,
                                         stdin=subprocess.DEVNULL, start_new_session=True)
        self.stopped = None

    def alive(self):
        return self.proc.poll() is None

    def stop(self, instant):
        if self.stopped is None:
            self.stopped = instant
            self.signal(signal.SIGINT)

    def signal(self, sig):
        if self.alive():
            try:
                os.killpg(self.proc.pid, sig)
            except ProcessLookupError:
                pass

    def reap(self, instant):
        if self.alive() and self.stopped is not None:
            age = instant - self.stopped
            if age > 16:
                self.signal(signal.SIGKILL)
            elif age > 12:
                self.signal(signal.SIGTERM)
        return not self.alive()


class Runtime:
    @staticmethod
    def recorder(folder, topics):
        return Child(['ros2', 'bag', 'record', '--storage', 'mcap', '--max-bag-size',
                      '2147483648', '--output', str(folder / 'raw'), *topics],
                     folder / 'logs' / 'recorder.log')

    @staticmethod
    def mapper(folder):
        from ament_index_python.packages import get_package_prefix
        exe = os.path.join(get_package_prefix('fast_lio'), 'lib', 'fast_lio', 'fastlio_mapping')
        return Child([exe, '--ros-args', '--params-file', str(folder / 'calibration' / 'fastlio.yaml')],
                     folder / 'logs' / 'fastlio.log')
