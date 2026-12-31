"""Create UTF-8 PAX archives for Windows x64 full SDK + standalone native library."""

import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile

name = 'folio-windows-x64'
Path('dist').mkdir(exist_ok=True)


def add_bytes(tar: tarfile.TarFile, arcname: str, data: bytes) -> None:
    info = tarfile.TarInfo(name=arcname)
    info.size = len(data)
    info.mode = 0o644
    tar.addfile(info, io.BytesIO(data))


def parse_abi_version() -> tuple[int, int]:
    header = Path('core/folio.h').read_text(encoding='utf8')
    m_maj = re.search(r'^#define\s+FOLIO_ABI_MAJOR\s+(\d+)u', header, re.M)
    m_min = re.search(r'^#define\s+FOLIO_ABI_MINOR\s+(\d+)u', header, re.M)
    if not m_maj or not m_min:
        raise ValueError('Missing ABI version in core/folio.h')
    return int(m_maj.group(1)), int(m_min.group(1))


def detect_blood_version() -> str:
    candidates = [
        os.environ.get('BLOOD_BIN'),
        os.path.join(os.environ['RUNNER_TEMP'], 'blood', 'bin', 'blood.exe') if 'RUNNER_TEMP' in os.environ else None,
        'blood.exe',
        'blood',
    ]
    for cand in candidates:
        if not cand:
            continue
        try:
            out = subprocess.check_output([cand, '--version'], stderr=subprocess.STDOUT, text=True).strip()
            if out:
                return out.splitlines()[0]
        except Exception:
            continue
    return 'unknown'


def collect_repo_files() -> list[str]:
    return [p for p in subprocess.check_output(['git', 'ls-files', '-z']).decode('utf8').split('\0') if p]


with tarfile.open('dist/folio-host-windows-x86_64.tar.gz', 'w:gz') as host:
    for path in ['build/folio-server.exe', 'build/folio-admin.exe', 'server/README.md']:
        host.add(path, arcname=Path(path).name)

abi_major, abi_minor = parse_abi_version()
manifest_bytes = (
    json.dumps(
        {
            'package': 'folio-native',
            'target': 'windows-x64',
            'library': 'lib/folio.dll',
            'header': 'include/folio.h',
            'abiMajor': abi_major,
            'abiMinor': abi_minor,
            'bloodToolchain': detect_blood_version(),
        },
        indent=2,
    )
    + '\n'
).encode('utf8')

native_entries: list[tuple[str, bytes]] = [
    ('lib/folio.dll', Path('build/folio.dll').read_bytes()),
    ('include/folio.h', Path('core/folio.h').read_bytes()),
    ('c-wrapper/folio_consumer.h', Path('bindings/c/folio_consumer.h').read_bytes()),
    ('c-wrapper/folio_consumer.c', Path('bindings/c/folio_consumer.c').read_bytes()),
    ('manifest.json', manifest_bytes),
]
sums_lines = [f'{hashlib.sha256(data).hexdigest()}  {rel}' for rel, data in native_entries]
sums_bytes = ('\n'.join(sums_lines) + '\n').encode('utf8')

with tarfile.open('dist/folio-sdk-native-windows-x86_64.tar.gz', 'w:gz', format=tarfile.PAX_FORMAT) as sdk_native:
    for rel, data in native_entries:
        add_bytes(sdk_native, f'windows-x64/{rel}', data)
    add_bytes(sdk_native, 'windows-x64/SHA256SUMS.txt', sums_bytes)

archive = Path(f'{name}.tar.gz')
paths = collect_repo_files()
with tarfile.open(archive, 'w:gz', format=tarfile.PAX_FORMAT) as package:
    for path in [*paths, 'build/folio.dll', 'build/folio-server.exe', 'build/folio-admin.exe', 'build/folio-file.exe', 'build/folio-sqlite.exe']:
        if path and not path.startswith('.'):
            package.add(path, arcname=f'{name}/{path}', recursive=False)

with tarfile.open(archive, 'r:gz') as package:
    package.extractall(os.environ['RUNNER_TEMP'], filter='data')
print(f'Extracted {archive.name} ({archive.stat().st_size} bytes)')
