"""Run both standalone CLI recipes in a clean working directory."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

for kind in ('file', 'markdown', 'sqlite'):
    doc = Path('cli', kind, 'README.md').read_text()
    recipe, = re.findall(r'```sh\n(.*?)\n```', doc, re.S)
    with tempfile.TemporaryDirectory() as td:
        shutil.copy2(Path('build', 'folio-'+kind), td)
        result = subprocess.run(['bash','-eu','-c',recipe], cwd=td,
                                env={**os.environ,'TMPDIR':td},check=True,capture_output=True,text=True)
        if kind=='sqlite':
            assert result.stdout.rstrip().endswith('n1|Folio|')
        print(kind, 'standalone README passed')
