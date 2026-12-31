"""Run with folio-file and folio-sqlite on PATH. Times one-way delivery via a local directory."""
from contextlib import closing
from pathlib import Path
import sqlite3
import statistics
import subprocess
import tempfile
import time


def write(source, records):
    if source.is_dir():
        for key, value in records.items():
            (source / key).write_bytes(value.encode())
    else:
        with closing(sqlite3.connect(source)) as db:
            db.execute('CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, body TEXT)')
            db.executemany('INSERT OR REPLACE INTO notes VALUES (?, ?)', records.items())
            db.commit()


def read(source):
    if source.is_dir():
        return {p.name: p.read_bytes().decode() for p in source.glob('*.md')}
    with closing(sqlite3.connect(source)) as db:
        return dict(db.execute('SELECT id, body FROM notes'))


def trial(kind, root):
    def run(*args):
        return subprocess.check_output(['folio-' + kind, *args], text=True).strip()

    exchange, invite = root / 'exchange', root / 'b.folio-invite'
    exchange.mkdir()
    if kind == 'file':
        a, b = root / 'a', root / 'b'
        a.mkdir()
        b.mkdir()
        count, size = 100, 1024
    else:
        a, b = root / 'a.db', root / 'b.db'
        count, size = 1000, 100
    expected = {f'{i}.md': str(i).ljust(size, 'x') for i in range(count)}
    write(a, expected)
    write(b, {})
    run('init', a, '--exchange', exchange)
    run('invite', a, run('request', b), invite)
    run('join', b, invite, '--exchange', exchange)

    def deliver():
        start = time.perf_counter()
        run('sync', a)
        run('sync', b)
        elapsed = time.perf_counter() - start
        if read(b) != expected:
            raise ValueError('Destination differs from source')
        return elapsed * 1000

    first = deliver()
    expected['0.md'] = 'y' * size
    write(a, {'0.md': expected['0.md']})
    return first, deliver()


if __name__ == '__main__':
    for kind in ('file', 'sqlite'):
        samples = []
        for _ in range(10):
            with tempfile.TemporaryDirectory() as directory:
                samples.append(trial(kind, Path(directory)))
        first, update = map(statistics.median, zip(*samples))
        print(f'{kind}: first {first:.1f} ms, update {update:.1f} ms')
