"""Create a UTF-8 PAX archive from tracked files plus the tested DLL."""

import os
from pathlib import Path
import subprocess
import tarfile

name = 'folio-windows-x64'
archive = Path(f'{name}.tar.gz')
paths = subprocess.check_output(['git', 'ls-files', '-z']).decode('utf8').split('\0')
with tarfile.open(archive, 'w:gz', format=tarfile.PAX_FORMAT) as package:
    for path in [*paths, 'build/folio.dll']:
        if path and not path.startswith('.'):
            package.add(path, arcname=f'{name}/{path}', recursive=False)

with tarfile.open(archive, 'r:gz') as package:
    package.extractall(os.environ['RUNNER_TEMP'], filter='data')
print(f'Extracted {archive.name} ({archive.stat().st_size} bytes)')
