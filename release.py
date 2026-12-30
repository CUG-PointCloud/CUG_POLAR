"""Build equivalent Windows, macOS and Ubuntu archives from the local POLAR build."""
import hashlib
import io
import json
from pathlib import Path
import tarfile
import zipfile
from native.package import refresh

root = Path(__file__).resolve().parent
version = json.loads((root / 'package.json').read_text(encoding='utf-8'))['version']
out = root.parent / '发布包' / ('POLAR-v' + version)
stem = 'POLAR-v' + version + '-Windows-macOS-Ubuntu'
tops = (
    'src', 'tests', 'onboard', 'launch', 'native', 'dist', 'maps', 'wired',
    'Mac一键脚本', 'Ubuntu一键脚本', 'Windows一键脚本', '打开完整算法.command', '打开离线巡检.command',
    '快速开始.txt', '跨电脑一键部署与使用说明.md', '地图管理说明.md', 'README.md', 'package.json',
    'package-lock.json', '.gitignore', '.prettierrc.json', 'build.mjs', 'tsconfig.json',
    'release.py', 'start.command', 'start.bat', 'start.sh', '打开POLAR工作台.bat',
    '打开POLAR工作台.command', '打开POLAR工作台.sh',
)
exclude = {'__pycache__', '.cache', 'node_modules', '.DS_Store', '.git', '.ssh', '.env',
           'logo-cug-light.png', 'logo-cug-dark.png', 'favicon-cug.png', '.subscriptions.json',
           '打开Go2W工作台.command', '打开Go2W工作台.bat', '.go2w-network.json'}


def files():
    for name in tops:
        top = root / name
        for p in sorted(top.rglob('*')) if top.is_dir() else [top]:
            rel = p.relative_to(root)
            if set(rel.parts) & exclude or p.suffix in {'.pyc', '.log', '.db3', '.pem', '.key', '.bak'}:
                continue
            if p.is_symlink() or p.resolve() != p:
                raise ValueError(p)
            if p.is_dir():
                continue
            data = p.read_bytes()
            if b'-----BEGIN OPENSSH ' + b'PRIVATE KEY-----' in data:
                raise ValueError('Private key in ' + str(rel))
            shell = p.suffix in {'.command', '.sh'}
            if shell:
                data = data.decode('utf-8-sig').replace('\r\n', '\n').encode()
            if p.suffix in {'.ps1', '.bat'}:
                data = data.decode('utf-8-sig').replace('\r\n', '\n').replace('\n', '\r\n').encode('utf-8-sig')
            yield 'POLAR/' + rel.as_posix(), data, 0o755 if shell else 0o644, p


def build():
    refresh()
    version_info = json.loads((root / 'dist/Lichtblick/web/go2w.json').read_text(encoding='utf-8'))
    if version_info['info']['version'] != version or b'<title>POLAR' not in (root / 'dist/Go2W.html').read_bytes():
        raise ValueError('Run npm run build before releasing')
    out.mkdir(parents=True, exist_ok=True)
    archives = [out / (stem + ext) for ext in ('.zip', '.tar.gz')]
    hashes = {}
    with zipfile.ZipFile(archives[0], 'w', zipfile.ZIP_DEFLATED) as z, tarfile.open(archives[1], 'w:gz', compresslevel=6) as t:
        for name, data, mode, p in files():
            info = zipfile.ZipInfo.from_file(p, name)
            info.create_system = 3
            info.external_attr = (0o100000 | mode) << 16
            z.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
            item = tarfile.TarInfo(name)
            item.size, item.mode, item.mtime = len(data), mode, int(p.stat().st_mtime)
            t.addfile(item, io.BytesIO(data))
            hashes[name] = hashlib.sha256(data).digest()
    with zipfile.ZipFile(archives[0]) as z, tarfile.open(archives[1], 'r:gz') as t:
        for name in z.namelist():
            if hashlib.sha256(z.read(name)).digest() != hashes[name]:
                raise ValueError(name)
            if name.endswith(('.command', '.sh')) and not (z.getinfo(name).external_attr >> 16 & 0o100):
                raise ValueError(name)
        for item in t:
            if hashlib.sha256(t.extractfile(item).read()).digest() != hashes.pop(item.name):
                raise ValueError(item.name)
            if item.name.endswith(('.command', '.sh')) and not item.mode & 0o100:
                raise ValueError(item.name)
        if hashes or z.namelist() != t.getnames():
            raise ValueError('Archive inventories differ')
        print(len(z.namelist()), 'files verified in both archives')
    lines = [hashlib.sha256(p.read_bytes()).hexdigest() + '  ' + p.name for p in archives]
    (out / 'SHA256SUMS.txt').write_bytes(('\n'.join(lines) + '\n').encode())
    print(out, [a.stat().st_size for a in archives])


if __name__ == '__main__':
    build()
