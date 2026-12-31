"""Run the repository quick start and both CLI recipes in clean directories."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

homepages = [Path(name).read_text() for name in ('README.md', 'README.en.md')]
for page in [*homepages, Path('REFERENCE.md').read_text()]:
    for link in re.findall(r'\]\(([^)]+)\)', page):
        if not link.startswith(('https://', '#')):
            assert Path(link.split('#')[0]).is_file(), link

def verify(kind, recipe, name):
    with tempfile.TemporaryDirectory() as td:
        shutil.copy2(Path('build', 'folio-'+kind), td)
        result = subprocess.run(['bash','-eu','-c',recipe], cwd=td,
                                env={**os.environ,'TMPDIR':td},check=True,capture_output=True,text=True)
        if kind=='sqlite':
            assert result.stdout.rstrip().endswith('n1|Folio|')
        elif name in ('README.md', 'README.en.md'):
            assert result.stdout.splitlines()[-2:] == ['Hello from A', 'Hello from B']
        print(name, kind, 'passed')


for kind, heading in [('file', 'Markdown'), ('sqlite', 'SQLite')]:
    for name, page in zip(('README.md', 'README.en.md'), homepages):
        section = page.split(f'### {heading}\n', 1)[1].split('\n##', 1)[0]
        verify(kind, re.findall(r'```sh\n(.*?)\n```', section, re.S)[0], name)
    path = Path('cli', kind, 'README.md')
    verify(kind, re.findall(r'```sh\n(.*?)\n```', path.read_text(), re.S)[0], str(path))
