"""Run the repository quick start and both CLI recipes in clean directories."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

homepage = Path('README.md').read_text()
for link in re.findall(r'\]\(([^)]+)\)', homepage):
    if not link.startswith(('https://', '#')):
        assert Path(link.split('#')[0]).is_file(), link

for kind, doc in [('file', homepage), ('file', Path('cli/file/README.md').read_text()),
                  ('sqlite', Path('cli/sqlite/README.md').read_text())]:
    recipe = re.findall(r'```sh\n(.*?)\n```', doc, re.S)[0]
    with tempfile.TemporaryDirectory() as td:
        shutil.copy2(Path('build', 'folio-'+kind), td)
        result = subprocess.run(['bash','-eu','-c',recipe], cwd=td,
                                env={**os.environ,'TMPDIR':td},check=True,capture_output=True,text=True)
        if kind=='sqlite':
            assert result.stdout.rstrip().endswith('n1|Folio|')
        print('root' if doc is homepage else kind, 'README passed')
