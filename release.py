"""Collect the already-built app, native host, sources, tests and ROS packages."""
from pathlib import Path
import json
import hashlib
import zipfile

root = Path(__file__).resolve().parent
dist = root / 'dist'
web = dist / 'Lichtblick' / 'web'
manifest = json.loads((web / 'go2w.json').read_text(encoding='utf-8'))
for name in ('go2w-survey.foxe', 'Go2W.html'):
    if (dist / name).read_bytes() != (web / name).read_bytes():
        raise SystemExit('Update the native host via native/package.py before releasing')
if hashlib.sha256((web / 'go2w-survey.foxe').read_bytes()).hexdigest() != manifest['sha256']:
    raise SystemExit('Panel hash mismatch')
version = json.loads((root / 'package.json').read_text(encoding='utf-8'))['version']
archive = root.parent / ('Go2W_Lichtblick-v' + version + '.zip')
paths = [root / name for name in (
    'src', 'tests', 'onboard', 'launch', 'native', 'dist', 'previews', 'README.md', 'package.json',
    'package-lock.json', '.gitignore', '.prettierrc.json', 'build.mjs', 'tsconfig.json',
    'start.command', 'start.bat', 'release.py')]
with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for top in paths:
        for path in sorted(top.rglob('*')) if top.is_dir() else [top]:
            if path.is_dir() or path.name in ('.DS_Store',) or '__pycache__' in path.parts:
                continue
            if path.is_symlink():
                raise ValueError(path)
            z.write(path, Path('Go2W_Lichtblick') / path.relative_to(root))
with zipfile.ZipFile(archive) as z:
    assert z.testzip() is None
    for path in ('start.command', 'dist/Lichtblick/start.command'):
        assert (z.getinfo('Go2W_Lichtblick/' + path).external_attr >> 16) & 0o100
    print(archive, len(z.namelist()), 'files', archive.stat().st_size, 'bytes')
