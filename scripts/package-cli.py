"""Package each native executable independently and verify the installed form."""
from pathlib import Path
import platform
import subprocess
import sys
import tarfile
import tempfile

os_name = platform.system().lower()
architecture = {'amd64':'x86_64', 'aarch64':'arm64'}.get(platform.machine().lower(),platform.machine().lower())
output = Path('dist')
output.mkdir(exist_ok=True)
for kind in ['file','sqlite']:
    name = f'folio-{kind}'
    binary = Path('build') / (name + ('.exe' if os_name == 'windows' else ''))
    archive = output / f'{name}-{os_name}-{architecture}.tar.gz'
    with tarfile.open(archive, 'w:gz') as package:
        package.add(binary,arcname=binary.name)
        package.add(Path('cli')/kind/'README.md',arcname='README.md')
    with tempfile.TemporaryDirectory(prefix=name+'-') as stage:
        with tarfile.open(archive) as package:
            package.extractall(stage,filter='data')
        for suite in ['scripts/test_native.py','scripts/test_spaces.py']:
            subprocess.run([sys.executable,suite,kind,'--bin',stage],check=True)
    print(archive)
