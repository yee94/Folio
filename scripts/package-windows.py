"""Create a UTF-8 PAX archive from tracked files plus the tested DLL."""

import os
from pathlib import Path
import subprocess
import tarfile

name = 'folio-windows-x64'
Path('dist').mkdir(exist_ok=True)
with tarfile.open('dist/folio-host-windows-x86_64.tar.gz', 'w:gz') as host:
    for path in ['build/folio-server.exe', 'build/folio-admin.exe', 'server/README.md']:
        host.add(path, arcname=Path(path).name)
with tarfile.open('dist/folio-sdk-native-windows-x86_64.tar.gz', 'w:gz') as sdk_native:
    sdk_native.add('build/folio.dll', arcname='windows-x64/lib/folio.dll')
    sdk_native.add('core/folio.h', arcname='windows-x64/include/folio.h')
    sdk_native.add('bindings/c/folio_consumer.h', arcname='windows-x64/c-wrapper/folio_consumer.h')
    sdk_native.add('bindings/c/folio_consumer.c', arcname='windows-x64/c-wrapper/folio_consumer.c')
archive = Path(f'{name}.tar.gz')
paths = subprocess.check_output(['git', 'ls-files', '-z']).decode('utf8').split('\0')
with tarfile.open(archive, 'w:gz', format=tarfile.PAX_FORMAT) as package:
    for path in [*paths, 'build/folio.dll', 'build/folio-server.exe', 'build/folio-admin.exe', 'build/folio-file.exe', 'build/folio-sqlite.exe']:
        if path and not path.startswith('.'):
            package.add(path, arcname=f'{name}/{path}', recursive=False)

with tarfile.open(archive, 'r:gz') as package:
    package.extractall(os.environ['RUNNER_TEMP'], filter='data')
print(f'Extracted {archive.name} ({archive.stat().st_size} bytes)')
