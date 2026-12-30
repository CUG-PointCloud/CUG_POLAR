"""Build an offline POLAR distribution from the pinned upstream web release."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / 'native'
DIST = ROOT / 'dist'
APP = DIST / 'Lichtblick'
WEB = APP / 'web'
UPSTREAM_HASH = '566996165056a81a2c191cb4117433b46dda37b247b8c031367c1bb38bffb210'


def build(upstream, sample):
    if hashlib.sha256(upstream.read_bytes()).hexdigest() != UPSTREAM_HASH:
        raise ValueError('Expected Lichtblick Web 1.32.1, checksum mismatch')
    with sample.open('rb') as f:
        if f.read(8) != b'\x89MCAP0\r\n':
            raise ValueError('Expected the synthetic Go2-W MCAP file')
    WEB.mkdir(exist_ok=True, parents=True)
    with tarfile.open(upstream, mode='r:gz') as release:
        for item in release:
            if not item.isfile() or item.name.endswith('.map'):
                continue
            relative = Path(item.name)
            if len(relative.parts) != 1 or relative.name in ('.', '..'):
                raise ValueError('Unexpected asset path ' + item.name)
            original = release.extractfile(item).read()
            if relative.name == 'index.html':
                html = original.decode('utf-8')
                tag = re.search(r'<script defer="defer" src="(main\.[a-f0-9]+\.js)"></script>', html)
                if not tag:
                    raise ValueError('Unknown script entry')
                html = html.replace(tag[0], '<script defer src="go2w-bootstrap.js"></script>')
                original = html.encode('utf-8')
            (WEB / relative).write_bytes(original)
    if sample.resolve() != (WEB / 'Go2W-demo.mcap').resolve():
        shutil.copyfile(sample, WEB / 'Go2W-demo.mcap')
    refresh()
    print('Ready:', APP)



def refresh():
    """Synchronize local extension, brand and launcher files without fetching upstream."""
    index = WEB / 'index.html'
    html = index.read_text(encoding='utf-8')
    entry = next(WEB.glob('main.*.js')).name
    html = re.sub(r'<title>.*?</title>', '<title>POLAR · Lichtblick</title>', html)
    html = re.sub(r'<link rel="(?:apple-touch-)?icon"[^>]*>', '', html)
    html = html.replace('</title>', '</title><link rel="icon" type="image/svg+xml" href="polar-icon.svg">')
    index.write_text(html, encoding='utf-8')
    shutil.copyfile(DIST / 'polar-icon.svg', WEB / 'polar-icon.svg')
    package = DIST / 'go2w-survey.foxe'
    with zipfile.ZipFile(package) as source:
        meta = json.loads(source.read('package.json'))
        if source.read('dist/extension.js') != (DIST / 'extension.js').read_bytes():
            raise ValueError('Rebuild with node build.mjs before packaging.')
    if meta['publisher'] != 'go2w' or meta['name'] != 'go2w-survey':
        raise ValueError('Unexpected panel bundle')
    info = {
        **meta,
        'id': meta['publisher'] + '.' + meta['name'],
        'qualifiedName': meta['displayName'] or meta['name'],
        'namespace': 'local', 'readme': '', 'changelog': '',
    }
    settings = {'info': info, 'entry': entry, 'sha256': hashlib.sha256(package.read_bytes()).hexdigest()}
    (WEB / 'go2w.json').write_text(json.dumps(settings, ensure_ascii=False, indent=2), encoding='utf-8')
    shutil.copyfile(package, WEB / package.name)
    shutil.copyfile(DIST / 'THIRD_PARTY_NOTICES.txt', APP / 'THIRD_PARTY_NOTICES.txt')
    shutil.copyfile(DIST / 'Go2W.html', WEB / 'Go2W.html')
    shutil.copyfile(NATIVE / 'bootstrap.js', WEB / 'go2w-bootstrap.js')
    for name in ('start.bat', 'start.command', 'start.py'):
        shutil.copy(ROOT / 'launch' / name, APP / name)
    for name in ('README.md', 'LICENSE-MPL-2.0.txt', 'bootstrap.js', 'package.py'):
        shutil.copy(NATIVE / name, APP / name)
    if (ROOT / 'start.sh').exists():
        (APP / 'start.sh').write_text('#!/usr/bin/env bash\nset -eu\ncd -P "$(dirname "$0")"\nexec python3 -I -B ./start.py "$@"\n', encoding='utf-8')


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('release', type=Path, help='lichtblick-web.tar.gz from v1.32.1')
    p.add_argument('sample', type=Path, help='Local synthetic office tour in ROS 2 MCAP format')
    args = p.parse_args()
    build(args.release, args.sample)
